import http, { type ClientRequest, type IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { demuxDockerBuffer, DockerStreamDemuxer, type DockerLogChunk } from "./stream.ts";

export type DockerConnection =
  | { kind: "unix"; socketPath: string }
  | { kind: "tcp"; host: string; port: number };

export interface DockerPortBinding {
  HostIp?: string;
  HostPort: string;
}

export interface DockerHealthcheck {
  Test: string[];
  Interval?: number;
  Timeout?: number;
  Retries?: number;
  StartPeriod?: number;
}

export interface DockerContainerSpec {
  Image: string;
  Env?: string[];
  Labels?: Record<string, string>;
  ExposedPorts?: Record<string, Record<string, never>>;
  HostConfig?: {
    Memory?: number;
    Binds?: string[];
    PortBindings?: Record<string, DockerPortBinding[]>;
    RestartPolicy?: { Name: string };
    [key: string]: unknown;
  };
  Healthcheck?: DockerHealthcheck;
  [key: string]: unknown;
}

export interface DockerContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels?: Record<string, string>;
  Ports?: Array<{
    IP?: string;
    PrivatePort: number;
    PublicPort?: number;
    Type: string;
  }>;
}

export interface DockerContainerInspect {
  Id: string;
  Name: string;
  Image?: string;
  Config: {
    Image?: string;
    Env?: string[];
    Labels?: Record<string, string>;
    ExposedPorts?: Record<string, unknown>;
  };
  HostConfig: {
    Memory?: number;
    Binds?: string[];
    PortBindings?: Record<string, DockerPortBinding[] | null>;
  };
  State: {
    Status?: string;
    Running?: boolean;
    Health?: { Status?: string };
  };
  Mounts?: Array<{
    Type?: string;
    Source?: string;
    Destination?: string;
  }>;
}

export interface DockerEvent {
  status?: string;
  id?: string;
  Type?: string;
  Action?: string;
  time?: number;
  Actor?: {
    ID?: string;
    Attributes?: Record<string, string>;
  };
}

export class DockerApiError extends Error {
  readonly statusCode: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;

  constructor(options: { statusCode: number; method: string; path: string; body: string }) {
    super(
      `Docker API ${options.method} ${options.path} failed with ${options.statusCode}: ${options.body}`,
    );
    this.name = "DockerApiError";
    this.statusCode = options.statusCode;
    this.method = options.method;
    this.path = options.path;
    this.body = options.body;
  }
}

export function parseDockerHost(dockerHost: string): DockerConnection {
  if (dockerHost.startsWith("unix://")) {
    return { kind: "unix", socketPath: dockerHost.slice("unix://".length) };
  }
  if (dockerHost.startsWith("/")) {
    return { kind: "unix", socketPath: dockerHost };
  }
  if (dockerHost.startsWith("tcp://") || dockerHost.startsWith("http://")) {
    const url = new URL(dockerHost.replace(/^tcp:\/\//, "http://"));
    return {
      kind: "tcp",
      host: url.hostname,
      port: url.port ? Number(url.port) : 2375,
    };
  }
  throw new Error(`Unsupported DOCKER_HOST: ${dockerHost}`);
}

export class DockerClient {
  private readonly connection: DockerConnection;

  constructor(connection: DockerConnection) {
    this.connection = connection;
  }

  async ping(): Promise<boolean> {
    try {
      const body = await this.requestText("GET", "/_ping", [200]);
      return body.trim() === "OK";
    } catch {
      return false;
    }
  }

  async listContainers(
    options: { all?: boolean; filters?: Record<string, string[]> } = {},
  ): Promise<DockerContainerSummary[]> {
    const query = new URLSearchParams();
    if (options.all) query.set("all", "1");
    if (options.filters) query.set("filters", JSON.stringify(options.filters));
    const suffix = query.size > 0 ? `?${query}` : "";
    return this.requestJson("GET", `/containers/json${suffix}`, [200]);
  }

  async inspectContainer(id: string): Promise<DockerContainerInspect> {
    return this.requestJson("GET", `/containers/${encodeURIComponent(id)}/json`, [200]);
  }

  async createContainer(
    name: string,
    spec: DockerContainerSpec,
  ): Promise<{ Id: string; Warnings?: string[] }> {
    const query = new URLSearchParams({ name });
    return this.requestJson("POST", `/containers/create?${query}`, [201], spec);
  }

  async startContainer(id: string): Promise<void> {
    await this.requestText("POST", `/containers/${encodeURIComponent(id)}/start`, [204, 304]);
  }

  async stopContainer(id: string, timeoutSeconds?: number): Promise<void> {
    const query = timeoutSeconds === undefined ? "" : `?t=${timeoutSeconds}`;
    await this.requestText(
      "POST",
      `/containers/${encodeURIComponent(id)}/stop${query}`,
      [204, 304],
    );
  }

  async restartContainer(id: string, timeoutSeconds?: number): Promise<void> {
    const query = timeoutSeconds === undefined ? "" : `?t=${timeoutSeconds}`;
    await this.requestText(
      "POST",
      `/containers/${encodeURIComponent(id)}/restart${query}`,
      [204, 304],
    );
  }

  async removeContainer(id: string, options: { force?: boolean; v?: boolean } = {}): Promise<void> {
    const query = new URLSearchParams();
    if (options.force) query.set("force", "1");
    if (options.v) query.set("v", "1");
    const suffix = query.size > 0 ? `?${query}` : "";
    await this.requestText("DELETE", `/containers/${encodeURIComponent(id)}${suffix}`, [204]);
  }

  async getContainerLogs(
    id: string,
    options: {
      tail?: number | "all";
      stdout?: boolean;
      stderr?: boolean;
      timestamps?: boolean;
    } = {},
  ): Promise<DockerLogChunk[]> {
    const query = this.logsQuery({ ...options, follow: false });
    const body = await this.requestBuffer(
      "GET",
      `/containers/${encodeURIComponent(id)}/logs?${query}`,
      [200],
    );
    return demuxDockerBuffer(body);
  }

  async streamContainerLogs(
    id: string,
    options: { tail?: number; timestamps?: boolean; signal?: AbortSignal } = {},
  ): Promise<Readable> {
    const query = this.logsQuery({ ...options, follow: true, stdout: true, stderr: true });
    const { req, res } = await this.requestRaw(
      "GET",
      `/containers/${encodeURIComponent(id)}/logs?${query}`,
    );
    await this.assertResponse(res, "GET", `/containers/${id}/logs`, [200]);
    const demuxer = new DockerStreamDemuxer();
    const finish = () => {
      if (!demuxer.writableEnded && !demuxer.destroyed) demuxer.end();
    };
    const destroy = () => {
      res.unpipe(demuxer);
      res.destroy();
      req.destroy();
      finish();
    };
    const cleanup = () => options.signal?.removeEventListener("abort", destroy);
    options.signal?.addEventListener("abort", destroy, { once: true });
    res.once("close", () => {
      cleanup();
      finish();
      req.destroy();
    });
    demuxer.once("close", () => {
      cleanup();
      req.destroy();
    });
    res.pipe(demuxer);
    return demuxer;
  }

  async execCommand(
    id: string,
    cmd: string[],
    options: { timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const created = await this.requestJson<{ Id: string }>(
      "POST",
      `/containers/${encodeURIComponent(id)}/exec`,
      [201],
      { AttachStdout: true, AttachStderr: true, Cmd: cmd },
    );
    const started = await this.requestRaw("POST", `/exec/${encodeURIComponent(created.Id)}/start`, {
      Detach: false,
      Tty: false,
    });
    await this.assertResponse(started.res, "POST", `/exec/${created.Id}/start`, [200]);
    const output = await this.readBuffer(started.res, options.timeoutMs);
    const chunks = demuxDockerBuffer(output);
    const inspect = await this.requestJson<{ ExitCode?: number }>(
      "GET",
      `/exec/${encodeURIComponent(created.Id)}/json`,
      [200],
    );
    return {
      exitCode: inspect.ExitCode ?? 0,
      stdout: chunks
        .filter((chunk) => chunk.stream === "stdout")
        .map((chunk) => chunk.text)
        .join(""),
      stderr: chunks
        .filter((chunk) => chunk.stream === "stderr")
        .map((chunk) => chunk.text)
        .join(""),
    };
  }

  async pullImage(fromImage: string, tag = "latest"): Promise<void> {
    const query = new URLSearchParams({ fromImage, tag });
    const { res } = await this.requestRaw("POST", `/images/create?${query}`);
    await this.assertResponse(res, "POST", "/images/create", [200]);
    const body = (await this.readBuffer(res)).toString("utf8");
    for (const line of body.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const progress = JSON.parse(line) as {
        error?: string;
        errorDetail?: { message?: string };
      };
      const error = progress.error ?? progress.errorDetail?.message;
      if (error) throw new Error(`Docker image pull failed: ${error}`);
    }
  }

  async streamEvents(
    filters: Record<string, string[]>,
    onEvent: (event: DockerEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const query = new URLSearchParams({ filters: JSON.stringify(filters) });
    const { req, res } = await this.requestRaw("GET", `/events?${query}`);
    await this.assertResponse(res, "GET", "/events", [200]);
    if (signal.aborted) {
      res.destroy();
      req.destroy();
      return;
    }
    const abort = () => {
      res.destroy();
      req.destroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    res.setEncoding("utf8");
    let buffered = "";
    try {
      for await (const chunk of res) {
        buffered += String(chunk);
        let newlineIndex = buffered.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffered.slice(0, newlineIndex).trim();
          buffered = buffered.slice(newlineIndex + 1);
          if (line) onEvent(JSON.parse(line) as DockerEvent);
          newlineIndex = buffered.indexOf("\n");
        }
      }
      const line = buffered.trim();
      if (line) onEvent(JSON.parse(line) as DockerEvent);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private logsQuery(options: {
    follow: boolean;
    tail?: number | "all";
    stdout?: boolean;
    stderr?: boolean;
    timestamps?: boolean;
  }): URLSearchParams {
    const query = new URLSearchParams();
    query.set("stdout", options.stdout === false ? "0" : "1");
    query.set("stderr", options.stderr === false ? "0" : "1");
    query.set("follow", options.follow ? "1" : "0");
    query.set("tail", String(options.tail ?? "all"));
    if (options.timestamps) query.set("timestamps", "1");
    return query;
  }

  private requestOptions(path: string): http.RequestOptions {
    if (this.connection.kind === "unix") {
      return { socketPath: this.connection.socketPath, path };
    }
    return { host: this.connection.host, port: this.connection.port, path };
  }

  private async requestRaw(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ req: ClientRequest; res: IncomingMessage }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          ...this.requestOptions(path),
          method,
          headers: body === undefined ? {} : { "content-type": "application/json" },
        },
        (res) => resolve({ req, res }),
      );
      req.once("error", reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }

  private async assertResponse(
    res: IncomingMessage,
    method: string,
    path: string,
    expectedStatuses: number[],
  ): Promise<void> {
    const statusCode = res.statusCode ?? 0;
    if (expectedStatuses.includes(statusCode)) return;
    const body = (await this.readBuffer(res)).toString("utf8");
    throw new DockerApiError({ statusCode, method, path, body });
  }

  private async readBuffer(res: IncomingMessage, timeoutMs?: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let timeout: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise =
        timeoutMs === undefined
          ? undefined
          : new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(() => {
                res.destroy();
                reject(new Error("Timed out reading Docker response"));
              }, timeoutMs);
            });
      const read = async () => {
        for await (const chunk of res) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      };
      await (timeoutPromise ? Promise.race([read(), timeoutPromise]) : read());
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    return Buffer.concat(chunks);
  }

  private async requestBuffer(
    method: string,
    path: string,
    expectedStatuses: number[],
    body?: unknown,
  ): Promise<Buffer> {
    const { res } = await this.requestRaw(method, path, body);
    if (!expectedStatuses.includes(res.statusCode ?? 0)) {
      const errorBody = (await this.readBuffer(res)).toString("utf8");
      throw new DockerApiError({
        statusCode: res.statusCode ?? 0,
        method,
        path,
        body: errorBody,
      });
    }
    return this.readBuffer(res);
  }

  private async requestText(
    method: string,
    path: string,
    expectedStatuses: number[],
    body?: unknown,
  ): Promise<string> {
    return (await this.requestBuffer(method, path, expectedStatuses, body)).toString("utf8");
  }

  private async requestJson<T>(
    method: string,
    path: string,
    expectedStatuses: number[],
    body?: unknown,
  ): Promise<T>;
  private async requestJson(
    method: string,
    path: string,
    expectedStatuses: number[],
    body?: unknown,
  ): Promise<unknown> {
    const text = await this.requestText(method, path, expectedStatuses, body);
    return text ? JSON.parse(text) : undefined;
  }
}
