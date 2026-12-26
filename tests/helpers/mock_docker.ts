import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DockerContainerSpec, DockerEvent } from "../../src/server/docker/client.ts";
import { BEDROCK_IMAGE } from "../../src/server/docker/spec.ts";

interface MockContainer {
  id: string;
  name: string;
  spec: DockerContainerSpec;
  running: boolean;
  health: "healthy" | "unhealthy" | "starting";
  logs: Array<{ stream: "stdout" | "stderr"; text: string }>;
}

interface MockExec {
  id: string;
  containerId: string;
  cmd: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
}

function frame(stream: "stdout" | "stderr", text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = stream === "stdout" ? 1 : 2;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function writeError(res: ServerResponse, status: number, message: string): void {
  writeJson(res, status, { message });
}

function imageKey(image: string): string {
  return image.includes(":") ? image : `${image}:latest`;
}

export class MockDockerServer {
  readonly socketPath: string;
  readonly tcpPort: number;
  readonly directory: string;
  private readonly unixServer: Server;
  private readonly tcpServer: Server;
  private readonly sockets = new Set<Socket>();
  private readonly containers = new Map<string, MockContainer>();
  private readonly execs = new Map<string, MockExec>();
  private readonly executedCommands: Array<{ containerId: string; cmd: string[] }> = [];
  private readonly actionCounts = new Map<string, { start: number; stop: number }>();
  private readonly images = new Set<string>();
  private readonly eventStreams = new Set<ServerResponse>();
  private readonly logStreams = new Map<string, Set<ServerResponse>>();
  private nextExecResult: { exitCode: number; stdout: string; stderr: string } | undefined;
  private nextPullError: string | undefined;
  private nextStartError: { status: number; message: string } | undefined;

  private constructor(options: {
    unixServer: Server;
    tcpServer: Server;
    socketPath: string;
    tcpPort: number;
    directory: string;
  }) {
    this.unixServer = options.unixServer;
    this.tcpServer = options.tcpServer;
    this.socketPath = options.socketPath;
    this.tcpPort = options.tcpPort;
    this.directory = options.directory;
  }

  static async start(): Promise<MockDockerServer> {
    const directory = mkdtempSync(path.join(tmpdir(), "mbsm-mock-docker-"));
    const socketPath = path.join(directory, "docker.sock");
    const mock = new MockDockerServer({
      unixServer: http.createServer(),
      tcpServer: http.createServer(),
      socketPath,
      tcpPort: 0,
      directory,
    });
    for (const server of [mock.unixServer, mock.tcpServer]) {
      server.on("request", (req, res) => {
        void mock.handle(req, res).catch((error) => {
          writeError(res, 500, error instanceof Error ? error.message : String(error));
        });
      });
      server.on("connection", (socket) => {
        mock.sockets.add(socket);
        socket.on("close", () => mock.sockets.delete(socket));
      });
    }
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        mock.unixServer.once("error", reject);
        mock.unixServer.listen(socketPath, () => resolve());
      }),
      new Promise<void>((resolve, reject) => {
        mock.tcpServer.once("error", reject);
        mock.tcpServer.listen(0, "127.0.0.1", () => resolve());
      }),
    ]);
    const address = mock.tcpServer.address();
    (mock as { tcpPort: number }).tcpPort =
      typeof address === "object" && address ? address.port : 0;
    return mock;
  }

  async close(): Promise<void> {
    this.dropEventStreams();
    this.finishLogStreams();
    for (const socket of this.sockets) socket.destroy();
    await Promise.all([
      new Promise<void>((resolve) => this.unixServer.close(() => resolve())),
      new Promise<void>((resolve) => this.tcpServer.close(() => resolve())),
    ]);
    rmSync(this.directory, { recursive: true, force: true });
  }

  markImagePulled(image = BEDROCK_IMAGE): void {
    this.images.add(imageKey(image));
  }

  createUnmanagedContainer(options: {
    name: string;
    gamePort?: number;
    bindPath?: string;
    running?: boolean;
  }): string {
    this.markImagePulled();
    const gamePort = options.gamePort ?? 19132;
    const id = randomUUID();
    this.containers.set(id, {
      id,
      name: options.name,
      running: options.running ?? false,
      health: "healthy",
      logs: [{ stream: "stdout", text: "imported log\n" }],
      spec: {
        Image: `${BEDROCK_IMAGE}:latest`,
        Env: ["EULA=TRUE", "VERSION=LATEST"],
        ExposedPorts: { [`${gamePort}/udp`]: {} },
        HostConfig: {
          Memory: 1024 * 1024 * 1024,
          Binds: options.bindPath ? [`${options.bindPath}:/data`] : [],
          PortBindings: {
            [`${gamePort}/udp`]: [{ HostPort: String(gamePort) }],
          },
        },
      },
    });
    return id;
  }

  getContainer(id: string): MockContainer | undefined {
    return this.containers.get(id);
  }

  containerCount(): number {
    return this.containers.size;
  }

  logStreamCount(id: string): number {
    return this.logStreams.get(id)?.size ?? 0;
  }

  getExecutedCommands(): Array<{ containerId: string; cmd: string[] }> {
    return [...this.executedCommands];
  }

  getActionCounts(id: string): { start: number; stop: number } {
    return { ...(this.actionCounts.get(id) ?? { start: 0, stop: 0 }) };
  }

  addLog(id: string, stream: "stdout" | "stderr", text: string): void {
    const container = this.containers.get(id);
    if (!container) return;
    container.logs.push({ stream, text });
    for (const res of this.logStreams.get(id) ?? []) {
      res.write(frame(stream, text));
    }
  }

  finishLogStreams(id?: string): void {
    for (const [containerId, streams] of this.logStreams) {
      if (id && containerId !== id) continue;
      for (const res of streams) res.end();
      this.logStreams.delete(containerId);
    }
  }

  setNextExecResult(result: { exitCode: number; stdout: string; stderr: string }): void {
    this.nextExecResult = result;
  }

  failNextPull(message: string): void {
    this.nextPullError = message;
  }

  failNextStart(status = 500, message = "mock start failure"): void {
    this.nextStartError = { status, message };
  }

  setContainerHealth(id: string, health: "healthy" | "unhealthy" | "starting"): void {
    const container = this.containers.get(id);
    if (container) container.health = health;
  }

  emitEvent(event: DockerEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    for (const res of this.eventStreams) res.write(line);
  }

  dropEventStreams(): void {
    for (const res of this.eventStreams) res.end();
    this.eventStreams.clear();
  }

  eventStreamCount(): number {
    return this.eventStreams.size;
  }

  async waitForEventStreamCount(count: number, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.eventStreams.size === count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${count} event streams (got ${this.eventStreams.size})`);
  }

  private emitContainerEvent(action: string, container: MockContainer): void {
    this.emitEvent({
      status: action,
      Action: action,
      Type: "container",
      id: container.id,
      Actor: {
        ID: container.id,
        Attributes: {
          name: container.name,
          ...container.spec.Labels,
        },
      },
    });
  }

  private findContainer(identifier: string): MockContainer | undefined {
    const exact = this.containers.get(identifier);
    if (exact) return exact;
    return [...this.containers.values()].find(
      (container) => container.name === identifier || container.id.startsWith(identifier),
    );
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://docker.local");
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/_ping") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("OK");
      return;
    }
    if (method === "GET" && url.pathname === "/events") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      this.eventStreams.add(res);
      req.on("close", () => this.eventStreams.delete(res));
      return;
    }
    if (method === "POST" && url.pathname === "/images/create") {
      const fromImage = url.searchParams.get("fromImage") ?? "";
      const tag = url.searchParams.get("tag") ?? "latest";
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (this.nextPullError) {
        res.write(`${JSON.stringify({ error: this.nextPullError })}\n`);
        this.nextPullError = undefined;
      } else {
        res.write(`${JSON.stringify({ status: `Pulling from ${fromImage}` })}\n`);
        res.write(`${JSON.stringify({ status: "Status: Image is up to date" })}\n`);
        this.images.add(imageKey(`${fromImage}:${tag}`));
      }
      res.end();
      return;
    }
    if (segments[0] === "exec" && segments[2] === "start" && method === "POST") {
      const exec = this.execs.get(segments[1]);
      if (!exec) {
        writeError(res, 404, "No such exec");
        return;
      }
      res.writeHead(200, { "content-type": "application/vnd.docker.raw-stream" });
      res.write(frame("stdout", exec.stdout));
      res.write(frame("stderr", exec.stderr));
      res.end();
      return;
    }
    if (segments[0] === "exec" && segments[2] === "json" && method === "GET") {
      const exec = this.execs.get(segments[1]);
      if (!exec) {
        writeError(res, 404, "No such exec");
        return;
      }
      writeJson(res, 200, { ID: exec.id, ExitCode: exec.exitCode });
      return;
    }
    if (segments[0] === "containers" && segments[1] === "json" && method === "GET") {
      writeJson(
        res,
        200,
        [...this.containers.values()].map((container) => this.summary(container)),
      );
      return;
    }
    if (segments[0] === "containers" && segments[1] === "create" && method === "POST") {
      const spec = JSON.parse(await readBody(req)) as DockerContainerSpec;
      if (!this.images.has(imageKey(spec.Image))) {
        writeError(res, 404, `No such image: ${spec.Image}`);
        return;
      }
      const name = url.searchParams.get("name") ?? randomUUID();
      if ([...this.containers.values()].some((container) => container.name === name)) {
        writeError(res, 409, `Container name ${name} is already in use`);
        return;
      }
      const id = randomUUID();
      this.containers.set(id, {
        id,
        name,
        spec,
        running: false,
        health: "healthy",
        logs: [{ stream: "stdout", text: `${name} created\n` }],
      });
      writeJson(res, 201, { Id: id, Warnings: [] });
      return;
    }
    if (segments[0] === "containers" && segments.length >= 2) {
      const container = this.findContainer(segments[1]);
      if (!container) {
        writeError(res, 404, "No such container");
        return;
      }
      if (method === "DELETE" && segments.length === 2) {
        if (container.running && url.searchParams.get("force") !== "1") {
          writeError(res, 409, "Container is running");
          return;
        }
        this.containers.delete(container.id);
        this.finishLogStreams(container.id);
        this.emitContainerEvent("destroy", container);
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "GET" && segments[2] === "json") {
        writeJson(res, 200, this.inspect(container));
        return;
      }
      if (method === "POST" && ["start", "stop", "restart"].includes(segments[2])) {
        const action = segments[2];
        if (action === "start") {
          if (this.nextStartError) {
            const failure = this.nextStartError;
            this.nextStartError = undefined;
            writeError(res, failure.status, failure.message);
            return;
          }
          if (container.running) {
            res.writeHead(304);
            res.end();
            return;
          }
          container.running = true;
          const startCounts = this.actionCounts.get(container.id) ?? { start: 0, stop: 0 };
          startCounts.start += 1;
          this.actionCounts.set(container.id, startCounts);
          this.emitContainerEvent("start", container);
        } else if (action === "stop") {
          if (!container.running) {
            res.writeHead(304);
            res.end();
            return;
          }
          container.running = false;
          const stopCounts = this.actionCounts.get(container.id) ?? { start: 0, stop: 0 };
          stopCounts.stop += 1;
          this.actionCounts.set(container.id, stopCounts);
          this.emitContainerEvent("die", container);
        } else {
          container.running = true;
          this.emitContainerEvent("die", container);
          this.emitContainerEvent("start", container);
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "GET" && segments[2] === "logs") {
        const follow = url.searchParams.get("follow") === "1";
        const tailParameter = url.searchParams.get("tail") ?? "all";
        const logs =
          tailParameter === "all" ? container.logs : container.logs.slice(-Number(tailParameter));
        res.writeHead(200, { "content-type": "application/vnd.docker.raw-stream" });
        for (const log of logs) res.write(frame(log.stream, log.text));
        if (!follow) {
          res.end();
          return;
        }
        let streams = this.logStreams.get(container.id);
        if (!streams) {
          streams = new Set();
          this.logStreams.set(container.id, streams);
        }
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (method === "POST" && segments[2] === "exec") {
        const body = JSON.parse(await readBody(req)) as { Cmd?: string[] };
        this.executedCommands.push({ containerId: container.id, cmd: body.Cmd ?? [] });
        const result = this.nextExecResult ?? {
          exitCode: 0,
          stdout: `executed:${(body.Cmd ?? []).join(" ")}\n`,
          stderr: "",
        };
        this.nextExecResult = undefined;
        const execId = randomUUID();
        this.execs.set(execId, {
          id: execId,
          containerId: container.id,
          cmd: body.Cmd ?? [],
          ...result,
        });
        writeJson(res, 201, { Id: execId });
        return;
      }
    }
    writeError(res, 404, `Unknown Docker endpoint ${method} ${url.pathname}`);
  }

  private summary(container: MockContainer) {
    const ports = Object.entries(container.spec.HostConfig?.PortBindings ?? {}).flatMap(
      ([containerPort, bindings]) => {
        const [privatePort, type] = containerPort.split("/");
        return (bindings ?? []).map((binding) => ({
          IP: binding.HostIp ?? "0.0.0.0",
          PrivatePort: Number(privatePort),
          PublicPort: Number(binding.HostPort),
          Type: type,
        }));
      },
    );
    return {
      Id: container.id,
      Names: [`/${container.name}`],
      Image: container.spec.Image,
      State: container.running ? "running" : "exited",
      Status: container.running
        ? `Up (${container.health === "starting" ? "health: starting" : container.health})`
        : "Exited (0)",
      Labels: container.spec.Labels ?? {},
      Ports: ports,
    };
  }

  private inspect(container: MockContainer) {
    const binds = container.spec.HostConfig?.Binds ?? [];
    return {
      Id: container.id,
      Name: `/${container.name}`,
      Image: container.spec.Image,
      Config: {
        Image: container.spec.Image,
        Env: container.spec.Env ?? [],
        Labels: container.spec.Labels ?? {},
        ExposedPorts: container.spec.ExposedPorts ?? {},
      },
      HostConfig: {
        Memory: container.spec.HostConfig?.Memory ?? 0,
        Binds: binds,
        PortBindings: container.spec.HostConfig?.PortBindings ?? {},
      },
      State: {
        Status: container.running ? "running" : "exited",
        Running: container.running,
        Health: { Status: container.health },
      },
      Mounts: binds.map((bind) => {
        const separator = bind.indexOf(":/");
        return {
          Type: "bind",
          Source: bind.slice(0, separator),
          Destination: bind.slice(separator + 1),
        };
      }),
    };
  }
}
