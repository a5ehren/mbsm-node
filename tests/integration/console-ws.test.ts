import { serve } from "@hono/node-server";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import WebSocket from "ws";
import { createAppRuntime } from "../../src/server/app.ts";
import { AuthService } from "../../src/server/auth/service.ts";
import { PlayerService } from "../../src/server/bedrock/players.ts";
import { loadConfig, type AppConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";
import { DockerClient } from "../../src/server/docker/client.ts";
import { ServerLifecycleService } from "../../src/server/docker/lifecycle.ts";
import { RealtimeHub } from "../../src/server/realtime/hub.ts";
import { MockDockerServer } from "../helpers/mock_docker.ts";

interface Harness {
  app: ReturnType<typeof createAppRuntime>["app"];
  injectWebSocket: ReturnType<typeof createAppRuntime>["injectWebSocket"];
  mock: MockDockerServer;
  db: ReturnType<typeof openDatabase>;
  config: AppConfig;
  cookie: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const mock = await MockDockerServer.start();
  const dataDir = mkdtempSync(path.join(tmpdir(), "mbsm-ws-test-"));
  const config = loadConfig({
    DATA_DIR: dataDir,
    LOGIN_PASSWORD: "ws-password",
    SESSION_SECRET: "ws-session",
    DOCKER_HOST: `unix://${mock.socketPath}`,
    NODE_ENV: "test",
  });
  const db = openDatabase(":memory:");
  const auth = new AuthService({ db, config });
  const docker = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
  const hub = new RealtimeHub();
  const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
  await lifecycle.init();
  const players = new PlayerService({
    lifecycle,
    docker,
    hub,
    fetchFn: (async () =>
      new Response(JSON.stringify({ xuid: "xuid-1" }), { status: 200 })) as typeof fetch,
  });
  const { app, injectWebSocket } = createAppRuntime({
    config,
    db,
    auth,
    docker,
    lifecycle,
    players,
  });
  const login = await app.request("http://example.com/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "ws-password" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  return {
    app,
    injectWebSocket,
    mock,
    db,
    config,
    cookie,
    dataDir,
    cleanup: async () => {
      db.close();
      await mock.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function api(harness: Harness, pathName: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cookie", harness.cookie);
  if (init.body) headers.set("content-type", "application/json");
  return Promise.resolve(
    harness.app.request(`http://example.com${pathName}`, { ...init, headers }),
  );
}

async function createServer(harness: Harness) {
  const response = await api(harness, "/api/servers", {
    method: "POST",
    body: JSON.stringify({ name: "console-server" }),
  });
  expect(response.status).toBe(201);
  return (await response.json()).server as { id: string; containerId: string };
}

describe("console WebSocket and player API", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await createHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  async function withServer<T>(fn: (port: number) => Promise<T>): Promise<T> {
    const server = serve({ fetch: harness.app.fetch, hostname: "127.0.0.1", port: 0 });
    harness.injectWebSocket(server);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      return await fn(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  function wsFailure(url: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.once("error", (error) => {
        const match = /Unexpected server response: (\d+)/.exec(error.message);
        resolve(Number(match?.[1] ?? 0));
      });
      ws.once("open", () => {
        ws.close();
        resolve(0);
      });
    });
  }

  it("rejects unauthenticated and cross-origin WebSocket upgrades", async () => {
    const server = await createServer(harness);
    await withServer(async (port) => {
      const base = `ws://127.0.0.1:${port}/api/servers/${server.id}/console`;
      expect(await wsFailure(base, {})).toBe(401);
      expect(
        await wsFailure(base, {
          cookie: harness.cookie,
          origin: "https://evil.example",
        }),
      ).toBe(403);
    });
  });

  it("streams logs, executes console commands, and aborts the log stream on close", async () => {
    const server = await createServer(harness);
    await withServer(async (port) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/servers/${server.id}/console`, {
        headers: { cookie: harness.cookie, origin: `http://127.0.0.1:${port}` },
      });
      await once(ws, "open");
      const messages: Array<Record<string, unknown>> = [];
      ws.on("message", (data) => {
        const text = Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Buffer.from(data as ArrayBuffer).toString("utf8");
        messages.push(JSON.parse(text) as Record<string, unknown>);
      });
      const deadline = Date.now() + 2_000;
      while (!messages.some((message) => message.type === "log") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(messages.some((message) => message.type === "log")).toBe(true);
      expect(harness.mock.logStreamCount(server.containerId)).toBe(1);

      harness.mock.setNextExecResult({ exitCode: 0, stdout: "list output\n", stderr: "" });
      ws.send(JSON.stringify({ type: "command", command: "list" }));
      while (
        !messages.some((message) => message.type === "commandResult") &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const result = messages.find((message) => message.type === "commandResult");
      expect(result).toMatchObject({ command: "list", exitCode: 0, stdout: "list output\n" });
      ws.close();
      await once(ws, "close");
      for (
        let index = 0;
        index < 100 && harness.mock.logStreamCount(server.containerId) !== 0;
        index += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(harness.mock.logStreamCount(server.containerId)).toBe(0);
    });
  });

  it("supports command, player list, kick, ban, op, and deop endpoints", async () => {
    const server = await createServer(harness);
    harness.mock.setNextExecResult({
      exitCode: 0,
      stdout: "There are 1/10 players online:\nSteve",
      stderr: "",
    });
    const players = await api(harness, `/api/servers/${server.id}/players`);
    expect(players.status).toBe(200);
    expect(await players.json()).toMatchObject({
      online: 1,
      max: 10,
      players: [{ name: "Steve", online: true, profile: { xuid: "xuid-1" } }],
    });

    const command = await api(harness, `/api/servers/${server.id}/command`, {
      method: "POST",
      body: JSON.stringify({ command: "say hello" }),
    });
    expect(command.status).toBe(200);
    for (const action of ["kick", "ban", "op", "deop"] as const) {
      const response = await api(harness, `/api/servers/${server.id}/players/Steve/${action}`, {
        method: "POST",
        body: JSON.stringify(action === "kick" || action === "ban" ? { reason: "rule break" } : {}),
      });
      expect(response.status).toBe(200);
    }
    const commands = harness.mock.getExecutedCommands().map((entry) => entry.cmd.join(" "));
    expect(commands).toContain("send-command say hello");
    expect(commands).toContain('send-command kick "Steve" rule break');
    expect(commands.filter((cmd) => cmd === 'send-command kick "Steve" rule break').length).toBe(2);
    expect(commands).toContain('send-command op "Steve"');
    expect(commands).toContain('send-command deop "Steve"');
    const bans = JSON.parse(
      await readFile(
        path.join(harness.dataDir, "servers", server.id, "banned-players.json"),
        "utf8",
      ),
    ) as Array<{ name: string; reason: string }>;
    expect(bans).toMatchObject([{ name: "Steve", reason: "rule break" }]);
  });
});
