import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createApp } from "../../src/server/app.ts";
import { AuthService } from "../../src/server/auth/service.ts";
import { loadConfig, type AppConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";
import { DockerClient } from "../../src/server/docker/client.ts";
import { ServerLifecycleService } from "../../src/server/docker/lifecycle.ts";
import { RealtimeHub } from "../../src/server/realtime/hub.ts";
import { MockDockerServer } from "../helpers/mock_docker.ts";

interface TestServer {
  id: string;
  name: string;
  containerId: string;
  version: string;
  memoryMb: number;
  gamePort: number;
  udpStart: number;
  transport: "nethernet" | "raknet";
  healthcheck: { mode: string };
}

interface Harness {
  app: ReturnType<typeof createApp>;
  mock: MockDockerServer;
  lifecycle: ServerLifecycleService;
  hub: RealtimeHub;
  db: ReturnType<typeof openDatabase>;
  config: AppConfig;
  cookie: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const mock = await MockDockerServer.start();
  const dataDir = mkdtempSync(path.join(tmpdir(), "mbsm-server-test-"));
  const config: AppConfig = loadConfig({
    DATA_DIR: dataDir,
    LOGIN_PASSWORD: "server-test-password",
    SESSION_SECRET: "server-test-session-secret",
    DOCKER_HOST: `unix://${mock.socketPath}`,
    NODE_ENV: "test",
  });
  const db = openDatabase(":memory:");
  const auth = new AuthService({ db, config });
  const docker = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
  const hub = new RealtimeHub();
  const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
  await lifecycle.init();
  const app = createApp({ config, db, auth, docker, lifecycle });
  const login = await app.request("http://example.com/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "server-test-password" }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(cookie).toContain("mbsm_session=");
  return {
    app,
    mock,
    lifecycle,
    hub,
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

function api(harness: Harness, pathName: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cookie", harness.cookie);
  if (init.body) headers.set("content-type", "application/json");
  return Promise.resolve(
    harness.app.request(`http://example.com${pathName}`, { ...init, headers }),
  );
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

async function createServer(harness: Harness, name = "alpha") {
  const response = await api(harness, "/api/servers", {
    method: "POST",
    body: jsonBody({ name }),
  });
  expect(response.status).toBe(201);
  const body = await response.json();
  return body.server as TestServer;
}

describe("server lifecycle API", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("creates, lists, inspects, controls, and reads logs for a server", async () => {
    const invalid = await api(harness, "/api/servers", {
      method: "POST",
      body: jsonBody({}),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "VALIDATION_ERROR" });

    const server = await createServer(harness);
    expect(server.gamePort).toBe(19132);
    expect(server.udpStart).toBe(20000);
    expect(server.containerId).toBeTruthy();
    expect(harness.mock.getContainer(server.containerId)?.running).toBe(true);

    const propertiesPath = path.join(harness.dataDir, "servers", server.id, "server.properties");
    const properties = await readFile(propertiesPath, "utf8");
    expect(properties).toContain("server-name=alpha\n");
    expect(properties).toContain("server-port=19132\n");
    expect(properties).toContain("transport=nethernet\n");
    expect(properties).toContain("server-udp-ports=20000:20000\n");
    expect(properties).toContain("server-udp-ports=20015:20015\n");

    harness.mock.setContainerHealth(server.containerId, "starting");
    const list = await api(harness, "/api/servers");
    expect(list.status).toBe(200);
    const listBody = await list.json();
    expect(listBody.servers).toHaveLength(1);
    expect(listBody.servers[0]).toMatchObject({ status: "running", health: "starting" });
    const get = await api(harness, `/api/servers/${server.id}`);
    expect((await get.json()).server).toMatchObject({
      name: "alpha",
      status: "running",
      health: "starting",
    });
    harness.mock.setContainerHealth(server.containerId, "unhealthy");
    const unhealthyList = await api(harness, "/api/servers");
    expect((await unhealthyList.json()).servers[0]).toMatchObject({
      status: "running",
      health: "unhealthy",
    });

    for (const action of ["stop", "start", "restart"] as const) {
      const response = await api(harness, `/api/servers/${server.id}/${action}`, {
        method: "POST",
        body: "{}",
      });
      expect(response.status).toBe(200);
    }
    expect(harness.mock.getContainer(server.containerId)?.running).toBe(true);

    harness.mock.addLog(server.containerId, "stderr", "integration warning\n");
    const logs = await api(harness, `/api/servers/${server.id}/logs?tail=10`);
    expect(logs.status).toBe(200);
    expect((await logs.json()).logs).toContainEqual({
      stream: "stderr",
      text: "integration warning\n",
    });

    const unreachableLifecycle = new ServerLifecycleService({
      db: harness.db,
      docker: new DockerClient({
        kind: "unix",
        socketPath: path.join(harness.dataDir, "missing-docker.sock"),
      }),
      config: harness.config,
      hub: new RealtimeHub(),
    });
    await expect(unreachableLifecycle.listServersWithStatus()).resolves.toMatchObject([
      { status: "unknown", health: "none" },
    ]);

    const stopped = await api(harness, `/api/servers/${server.id}/stop`, {
      method: "POST",
      body: "{}",
    });
    expect(stopped.status).toBe(200);
    const stoppedServer = await api(harness, `/api/servers/${server.id}`);
    expect((await stoppedServer.json()).server).toMatchObject({
      status: "exited",
      health: "unhealthy",
    });

    const docker = new DockerClient({ kind: "unix", socketPath: harness.mock.socketPath });
    await docker.removeContainer(server.containerId, { force: true });
    const missing = await api(harness, `/api/servers/${server.id}`);
    expect((await missing.json()).server).toMatchObject({ status: "missing", health: "none" });
  });

  it("removes the orphan container, database row, and data directory when initial start fails", async () => {
    harness.mock.failNextStart();
    const response = await api(harness, "/api/servers", {
      method: "POST",
      body: jsonBody({ name: "start-failure" }),
    });
    expect(response.status).toBe(502);
    expect(harness.mock.containerCount()).toBe(0);
    const list = await api(harness, "/api/servers");
    expect((await list.json()).servers).toEqual([]);
    expect(await readdir(path.join(harness.dataDir, "servers"))).toEqual([]);
  });

  it("declaratively recreates containers for rename, version, memory, port, transport, and healthcheck", async () => {
    const server = await createServer(harness);
    let current = server;
    const originalContainerId = server.containerId;

    const updates: Array<{
      path: string;
      method: "POST" | "PUT";
      body: Record<string, unknown>;
      verify: (updated: typeof current) => void | Promise<void>;
    }> = [
      {
        path: "rename",
        method: "POST",
        body: { name: "alpha-renamed" },
        verify: async (updated) => {
          expect(updated.name).toBe("alpha-renamed");
          const properties = await readFile(
            path.join(harness.dataDir, "servers", updated.id, "server.properties"),
            "utf8",
          );
          expect(properties).toContain("server-name=alpha-renamed\n");
        },
      },
      {
        path: "version",
        method: "POST",
        body: { version: "1.21.1" },
        verify: (updated) => expect(updated.version).toBe("1.21.1"),
      },
      {
        path: "memory",
        method: "PUT",
        body: { memoryMb: 3072 },
        verify: (updated) => {
          expect(updated.memoryMb).toBe(3072);
          expect(harness.mock.getContainer(updated.containerId)?.spec.HostConfig?.Memory).toBe(
            3072 * 1024 * 1024,
          );
        },
      },
      {
        path: "port",
        method: "PUT",
        body: { gamePort: 19300, udpStart: 20100 },
        verify: async (updated) => {
          expect(updated.gamePort).toBe(19300);
          expect(updated.udpStart).toBe(20100);
          const spec = harness.mock.getContainer(updated.containerId)?.spec;
          expect(spec?.HostConfig?.PortBindings?.["19300/tcp"]).toEqual([{ HostPort: "19300" }]);
          expect(spec?.HostConfig?.PortBindings?.["20100/udp"]).toEqual([{ HostPort: "20100" }]);
          expect(spec?.HostConfig?.PortBindings?.["20115/udp"]).toEqual([{ HostPort: "20115" }]);
          const properties = await readFile(
            path.join(harness.dataDir, "servers", updated.id, "server.properties"),
            "utf8",
          );
          expect(properties).toContain("server-port=19300\n");
          expect(properties).toContain("server-udp-ports=20100:20100\n");
        },
      },
      {
        path: "transport",
        method: "PUT",
        body: { transport: "raknet" },
        verify: async (updated) => {
          expect(updated.transport).toBe("raknet");
          const properties = await readFile(
            path.join(harness.dataDir, "servers", updated.id, "server.properties"),
            "utf8",
          );
          expect(properties).toContain("transport=raknet\n");
        },
      },
      {
        path: "healthcheck",
        method: "PUT",
        body: { mode: "disabled" },
        verify: (updated) => {
          expect(updated.healthcheck.mode).toBe("disabled");
          expect(harness.mock.getContainer(updated.containerId)?.spec.Healthcheck).toEqual({
            Test: ["NONE"],
          });
        },
      },
    ];

    for (const update of updates) {
      const response = await api(harness, `/api/servers/${current.id}/${update.path}`, {
        method: update.method,
        body: jsonBody(update.body),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      const updated = body.server as TestServer;
      expect(updated.containerId).toBeTruthy();
      expect(updated.containerId).not.toBe(originalContainerId);
      expect(harness.mock.getContainer(updated.containerId)?.running).toBe(true);
      await update.verify(updated);
      current = updated;
    }
    expect(harness.mock.containerCount()).toBe(1);

    const other = await createServer(harness, "beta");
    const beforeConflict = current.containerId;
    const udpConflict = await api(harness, `/api/servers/${current.id}/port`, {
      method: "PUT",
      body: jsonBody({ gamePort: current.gamePort, udpStart: other.udpStart }),
    });
    expect(udpConflict.status).toBe(409);
    expect(harness.mock.getContainer(beforeConflict)?.running).toBe(true);
    const conflict = await api(harness, `/api/servers/${current.id}/rename`, {
      method: "POST",
      body: jsonBody({ name: other.name }),
    });
    expect(conflict.status).toBe(409);
    expect(harness.mock.getContainer(beforeConflict)?.running).toBe(true);
  });

  it("gets and updates config, propagates public IP settings, and generates WireGuard configs", async () => {
    const server = await createServer(harness);
    const initial = await api(harness, `/api/servers/${server.id}/config`);
    expect(initial.status).toBe(200);
    expect((await initial.json()).properties["server-name"]).toBe("alpha");

    const updated = await api(harness, `/api/servers/${server.id}/config`, {
      method: "PUT",
      body: jsonBody({ properties: { difficulty: "hard" } }),
    });
    expect(updated.status).toBe(200);
    expect((await updated.json()).properties.difficulty).toBe("hard");

    const raw = "# custom comment\nserver-name=raw-name\n";
    const replaced = await api(harness, `/api/servers/${server.id}/config`, {
      method: "PUT",
      body: jsonBody({ content: raw }),
    });
    expect(replaced.status).toBe(200);
    expect((await replaced.json()).content).toBe(raw);

    const badSettings = await api(harness, "/api/settings", {
      method: "PUT",
      body: jsonBody({ public_ip: "not-an-ip" }),
    });
    expect(badSettings.status).toBe(400);
    expect((await badSettings.json()).code).toBe("INVALID_PUBLIC_IP");

    const settings = await api(harness, "/api/settings", {
      method: "PUT",
      body: jsonBody({ public_ip: "203.0.113.8" }),
    });
    expect(settings.status).toBe(200);
    expect((await settings.json()).settings.public_ip).toBe("203.0.113.8");
    const propagated = await readFile(
      path.join(harness.dataDir, "servers", server.id, "server.properties"),
      "utf8",
    );
    expect(propagated).toContain("# custom comment\n");
    expect(propagated).toContain("server-udp-ports=203.0.113.8:20000:20000\n");

    const wireguard = await api(harness, "/api/wireguard");
    expect(wireguard.status).toBe(200);
    const configs = await wireguard.json();
    expect(configs.vpsConfig).toContain("--dport 19132");
    expect(configs.vpsConfig).toContain("--dport 20000:20015");
    expect(configs.homeConfig).toContain("Endpoint = 203.0.113.8:51820");
  });

  it("streams connected, server:updated, and server:status events over SSE", async () => {
    const response = await api(harness, "/api/events");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    expect(reader).toBeTruthy();
    if (!reader) return;
    const decoder = new TextDecoder();
    const readUntil = async (token: string): Promise<string> => {
      let text = "";
      const deadline = Date.now() + 2_000;
      while (!text.includes(token) && Date.now() < deadline) {
        const result = await reader.read();
        if (result.done) break;
        text += decoder.decode(result.value, { stream: true });
      }
      expect(text).toContain(token);
      return text;
    };

    await readUntil("event: connected");
    const updatedEvent = readUntil("event: server:updated");
    const server = await createServer(harness, "streamed");
    await updatedEvent;

    const statusEvent = readUntil("event: server:status");
    const stopped = await api(harness, `/api/servers/${server.id}/stop`, {
      method: "POST",
      body: "{}",
    });
    expect(stopped.status).toBe(200);
    const statusText = await statusEvent;
    expect(statusText).toContain("server:status");
    expect(statusText).toContain("stopped");
    await reader.cancel();
    expect(harness.hub.subscriberCount).toBe(0);
  });

  it("imports an unmanaged container and deletes servers with or without data", async () => {
    const externalDir = mkdtempSync(path.join(tmpdir(), "mbsm-import-data-"));
    await writeFile(path.join(externalDir, "server.properties"), "# imported\nlevel-name=Legacy\n");
    const unmanagedId = harness.mock.createUnmanagedContainer({
      name: "legacy",
      gamePort: 19500,
      bindPath: externalDir,
      running: true,
    });

    const unmanaged = await api(harness, "/api/servers/unmanaged");
    expect(unmanaged.status).toBe(200);
    expect(
      (await unmanaged.json()).containers.some(
        (container: { Id: string }) => container.Id === unmanagedId,
      ),
    ).toBe(true);

    const imported = await api(harness, "/api/servers/import", {
      method: "POST",
      body: jsonBody({ containerId: unmanagedId, name: "legacy-imported" }),
    });
    expect(imported.status).toBe(201);
    const server = (await imported.json()).server as {
      id: string;
      containerId: string;
      gamePort: number;
      memoryMb: number;
    };
    expect(server.gamePort).toBe(19500);
    expect(server.memoryMb).toBe(1024);
    expect(server.containerId).not.toBe(unmanagedId);
    expect(harness.mock.getContainer(unmanagedId)).toBeUndefined();
    const container = harness.mock.getContainer(server.containerId);
    expect(container?.running).toBe(true);
    expect(container?.spec.HostConfig?.Binds).toEqual([`${externalDir}:/data`]);
    const importedProperties = await readFile(path.join(externalDir, "server.properties"), "utf8");
    expect(importedProperties).toContain("# imported\n");
    expect(importedProperties).toContain("server-udp-ports=20000:20000\n");

    const deleted = await api(harness, `/api/servers/${server.id}?deleteData=false`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect(harness.mock.getContainer(server.containerId)).toBeUndefined();
    expect(await readFile(path.join(externalDir, "server.properties"), "utf8")).toBeTruthy();

    const disposable = await createServer(harness, "disposable");
    const disposableDir = path.join(harness.dataDir, "servers", disposable.id);
    const remove = await api(harness, `/api/servers/${disposable.id}?deleteData=true`, {
      method: "DELETE",
    });
    expect(remove.status).toBe(200);
    expect((await api(harness, "/api/servers")).status).toBe(200);
    expect((await (await api(harness, "/api/servers")).json()).servers).toHaveLength(0);
    expect(existsSync(disposableDir)).toBe(false);
    rmSync(externalDir, { recursive: true, force: true });
  });
});
