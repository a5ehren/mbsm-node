import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { openDatabase } from "../../src/server/db/client.ts";
import {
  DockerApiError,
  DockerClient,
  parseDockerHost,
  type DockerConnection,
} from "../../src/server/docker/client.ts";
import { DockerEventWatcher } from "../../src/server/docker/events.ts";
import { BEDROCK_IMAGE } from "../../src/server/docker/spec.ts";
import { RealtimeHub, type RealtimeEvent } from "../../src/server/realtime/hub.ts";
import { MockDockerServer } from "../helpers/mock_docker.ts";

function connectionFor(kind: "unix" | "tcp", mock: MockDockerServer): DockerConnection {
  return kind === "unix"
    ? { kind: "unix", socketPath: mock.socketPath }
    : { kind: "tcp", host: "127.0.0.1", port: mock.tcpPort };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error(message);
}

for (const kind of ["unix", "tcp"] as const) {
  describe(`DockerClient over ${kind}`, () => {
    let mock: MockDockerServer;
    let client: DockerClient;

    beforeEach(async () => {
      mock = await MockDockerServer.start();
      client = new DockerClient(connectionFor(kind, mock));
      mock.markImagePulled();
    });

    afterEach(async () => {
      await mock.close();
    });

    it("pings and manages the container lifecycle", async () => {
      expect(await client.ping()).toBe(true);
      const created = await client.createContainer(`mbsm-${kind}-lifecycle`, {
        Image: BEDROCK_IMAGE,
        Labels: { test: kind },
      });
      expect(created.Id).toBeTruthy();
      await client.startContainer(created.Id);
      let inspect = await client.inspectContainer(created.Id);
      expect(inspect.State.Running).toBe(true);
      expect((await client.listContainers({ all: true })).some((c) => c.Id === created.Id)).toBe(
        true,
      );
      await client.restartContainer(created.Id);
      await client.stopContainer(created.Id);
      inspect = await client.inspectContainer(created.Id);
      expect(inspect.State.Running).toBe(false);
      await client.removeContainer(created.Id);
      expect((await client.listContainers({ all: true })).some((c) => c.Id === created.Id)).toBe(
        false,
      );
    });

    it("returns demultiplexed logs and streams follow logs", async () => {
      const created = await client.createContainer(`mbsm-${kind}-logs`, { Image: BEDROCK_IMAGE });
      await client.startContainer(created.Id);
      mock.addLog(created.Id, "stderr", "warn\n");
      const logs = await client.getContainerLogs(created.Id, { tail: "all" });
      expect(logs).toEqual([
        { stream: "stdout", text: `mbsm-${kind}-logs created\n` },
        { stream: "stderr", text: "warn\n" },
      ]);

      const controller = new AbortController();
      const stream = await client.streamContainerLogs(created.Id, {
        signal: controller.signal,
      });
      const received: Array<{ stream: string; text: string }> = [];
      stream.on("data", (chunk) => received.push(chunk));
      await waitFor(() => received.length > 0, "initial log was not received");
      mock.addLog(created.Id, "stdout", "live\n");
      await waitFor(
        () => received.some((chunk) => chunk.text === "live\n"),
        "live log was not received",
      );
      const closed = once(stream, "close");
      controller.abort();
      await closed;
      mock.finishLogStreams(created.Id);
    });

    it("executes commands and returns stdout, stderr, and exit code", async () => {
      const created = await client.createContainer(`mbsm-${kind}-exec`, { Image: BEDROCK_IMAGE });
      await client.startContainer(created.Id);
      mock.setNextExecResult({ exitCode: 7, stdout: "out\n", stderr: "err\n" });
      const result = await client.execCommand(created.Id, ["echo", "hello"]);
      expect(result).toEqual({ exitCode: 7, stdout: "out\n", stderr: "err\n" });
    });

    it("pulls a missing image after create returns 404", async () => {
      const missingImage = "example/missing-bedrock";
      await expect(
        client.createContainer(`mbsm-${kind}-missing`, { Image: missingImage }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await client.pullImage(missingImage, "latest");
      const created = await client.createContainer(`mbsm-${kind}-missing`, { Image: missingImage });
      expect(created.Id).toBeTruthy();
    });

    it("surfaces Docker API errors with status, method, path, and body", async () => {
      const failure = await client.inspectContainer("missing").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DockerApiError);
      if (!(failure instanceof DockerApiError)) return;
      expect(failure.statusCode).toBe(404);
      expect(failure.method).toBe("GET");
      expect(failure.path).toContain("/containers/missing/json");
      expect(failure.body).toContain("No such container");
    });
  });
}

describe("DockerEventWatcher", () => {
  it("publishes events and reconnects after the events stream drops", async () => {
    const mock = await MockDockerServer.start();
    const client = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
    const db = openDatabase(":memory:");
    const hub = new RealtimeHub();
    const events: RealtimeEvent[] = [];
    const unsubscribe = hub.subscribe((event) => events.push(event));
    const watcher = new DockerEventWatcher({
      docker: client,
      db,
      hub,
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
    });
    watcher.start();
    await mock.waitForEventStreamCount(1);
    mock.emitEvent({
      status: "start",
      Action: "start",
      Type: "container",
      id: "one",
      Actor: { ID: "one", Attributes: { "bds-manager.server-id": "server-one" } },
    });
    await waitFor(
      () => events.some((event) => event.type === "server:status" && event.status === "running"),
      "start event was not published",
    );

    mock.dropEventStreams();
    await mock.waitForEventStreamCount(1);
    mock.emitEvent({
      status: "health_status: unhealthy",
      Action: "health_status: unhealthy",
      Type: "container",
      id: "one",
      Actor: { ID: "one", Attributes: { "bds-manager.server-id": "server-one" } },
    });
    await waitFor(
      () => events.some((event) => event.type === "server:health" && event.health === "unhealthy"),
      "health event was not published after reconnect",
    );
    watcher.stop();
    unsubscribe();
    db.close();
    await mock.close();
  });
});

describe("parseDockerHost", () => {
  it("parses Unix and TCP Docker hosts", () => {
    expect(parseDockerHost("unix:///tmp/docker.sock")).toEqual({
      kind: "unix",
      socketPath: "/tmp/docker.sock",
    });
    expect(parseDockerHost("/tmp/docker.sock")).toEqual({
      kind: "unix",
      socketPath: "/tmp/docker.sock",
    });
    expect(parseDockerHost("tcp://localhost:2375")).toEqual({
      kind: "tcp",
      host: "localhost",
      port: 2375,
    });
    expect(parseDockerHost("http://127.0.0.1:2376")).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 2376,
    });
  });
});
