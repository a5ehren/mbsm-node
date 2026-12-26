import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  assertValidPublicIp,
  allocateGamePort,
  allocateUdpBlock,
  extractPublishedHostPorts,
  validateUdpBlock,
} from "../bedrock/nethernet.ts";
import {
  DEFAULT_HEALTHCHECK,
  healthcheckConfigSchema,
  type HealthcheckConfig,
} from "../bedrock/healthcheck.ts";
import { parseServerProperties, updateServerProperties } from "../bedrock/properties.ts";
import type { AppConfig } from "../config.ts";
import { HttpError } from "../errors.ts";
import type { RealtimeHub } from "../realtime/hub.ts";
import {
  DockerApiError,
  type DockerClient,
  type DockerContainerInspect,
  type DockerContainerSummary,
} from "./client.ts";
import type { DockerLogChunk } from "./stream.ts";
import { BEDROCK_IMAGE, MANAGED_LABEL, buildContainerSpec, type ServerRecord } from "./spec.ts";

export interface ManagerSettings {
  public_ip: string;
  udp_range_base: string;
  wg_public_iface: string;
  wg_interface: string;
  wg_home_ip: string;
}

export interface CreateServerInput {
  name: string;
  version?: string;
  memoryMb?: number;
  gamePort?: number;
  udpStart?: number;
  transport?: "nethernet" | "raknet";
  healthcheck?: HealthcheckConfig;
  start?: boolean;
}

export type ServerWithStatus = ServerRecord & {
  status: string;
  health: string;
};

const settingKeys = [
  "public_ip",
  "udp_range_base",
  "wg_public_iface",
  "wg_interface",
  "wg_home_ip",
] as const;

function isDockerNotFound(error: unknown): boolean {
  return error instanceof DockerApiError && error.statusCode === 404;
}

function rowToServer(row: Record<string, unknown>): ServerRecord {
  const parsedHealthcheck = healthcheckConfigSchema.safeParse(
    JSON.parse(String(row.healthcheck_json)),
  );
  return {
    id: String(row.id),
    name: String(row.name),
    containerId: typeof row.container_id === "string" ? row.container_id : null,
    version: String(row.version),
    memoryMb: Number(row.memory_mb),
    gamePort: Number(row.game_port),
    udpStart: Number(row.udp_start),
    transport: String(row.transport) === "raknet" ? "raknet" : "nethernet",
    healthcheck: parsedHealthcheck.success ? parsedHealthcheck.data : DEFAULT_HEALTHCHECK,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const containerStatuses = new Set([
  "running",
  "stopped",
  "exited",
  "created",
  "restarting",
  "paused",
  "missing",
  "unknown",
]);

function normalizeContainerStatus(status: string | undefined): string {
  const normalized = status?.toLowerCase() ?? "unknown";
  return containerStatuses.has(normalized) ? normalized : "unknown";
}

function normalizeHealth(health: string | undefined): string {
  const normalized = health?.toLowerCase();
  return normalized === "healthy" || normalized === "unhealthy" || normalized === "starting"
    ? normalized
    : "none";
}

function healthFromSummaryStatus(status: string | undefined): string {
  const match = status?.match(/\((healthy|unhealthy|health:\s*starting)\)/i);
  if (!match) return "none";
  return match[1].toLowerCase().includes("starting") ? "starting" : match[1].toLowerCase();
}

export class ServerLifecycleService {
  private readonly db: DatabaseSync;
  private readonly docker: DockerClient;
  private readonly config: AppConfig;
  readonly hub: RealtimeHub;
  private readonly locks = new Map<string, Promise<unknown>>();
  private hostDataDir: string;

  constructor(options: {
    db: DatabaseSync;
    docker: DockerClient;
    config: AppConfig;
    hub: RealtimeHub;
  }) {
    this.db = options.db;
    this.docker = options.docker;
    this.config = options.config;
    this.hub = options.hub;
    this.hostDataDir = options.config.hostDataDir ?? options.config.dataDir;
  }

  async init(): Promise<void> {
    if (this.config.hostDataDir) {
      this.hostDataDir = this.config.hostDataDir;
      return;
    }
    const selfContainerId = process.env.HOSTNAME;
    if (selfContainerId) {
      try {
        const inspect = await this.docker.inspectContainer(selfContainerId);
        const mount = inspect.Mounts?.find((entry) => entry.Destination === this.config.dataDir);
        if (mount?.Source) {
          this.hostDataDir = mount.Source;
          return;
        }
      } catch {}
    }
    this.hostDataDir = this.config.dataDir;
  }

  async withServerLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.locks.set(id, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(id) === next) this.locks.delete(id);
    }
  }

  getSettings(): ManagerSettings {
    const rows = this.db
      .prepare(
        `SELECT key, value FROM settings WHERE key IN (${settingKeys.map(() => "?").join(",")})`,
      )
      .all(...settingKeys);
    const values = Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
    return {
      public_ip: values.public_ip ?? "",
      udp_range_base: values.udp_range_base ?? "20000",
      wg_public_iface: values.wg_public_iface ?? "eth0",
      wg_interface: values.wg_interface ?? "wg0",
      wg_home_ip: values.wg_home_ip ?? "10.8.0.2",
    };
  }

  async updateSettings(patch: Partial<ManagerSettings>): Promise<ManagerSettings> {
    const current = this.getSettings();
    const next = { ...current, ...patch };
    assertValidPublicIp(next.public_ip);
    const udpBase = Number(next.udp_range_base);
    if (!Number.isInteger(udpBase) || udpBase < 1024 || udpBase > 60000) {
      throw new HttpError(
        400,
        "INVALID_UDP_RANGE_BASE",
        "udp_range_base must be an integer between 1024 and 60000",
      );
    }
    for (const key of ["wg_public_iface", "wg_interface", "wg_home_ip"] as const) {
      if (!next[key].trim())
        throw new HttpError(400, "INVALID_SETTING", `${key} must not be blank`);
    }
    const write = this.db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    for (const key of settingKeys) write.run(key, next[key]);
    if (next.public_ip !== current.public_ip) {
      for (const server of this.listServers()) {
        await this.writeServerProperties(server);
      }
    }
    return next;
  }

  listServers(): ServerRecord[] {
    return this.db
      .prepare("SELECT * FROM servers ORDER BY created_at, name")
      .all()
      .map((row) => rowToServer(row));
  }

  getServer(id: string): ServerRecord {
    const row = this.db.prepare("SELECT * FROM servers WHERE id = ?").get(id);
    if (!row) throw new HttpError(404, "SERVER_NOT_FOUND", `Server ${id} was not found`);
    return rowToServer(row);
  }

  getServerDataDir(id: string): string {
    this.getServer(id);
    const override = this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(`server_host_path.${id}`)?.value;
    if (typeof override === "string" && override) return override;
    return this.serverDataDir(id);
  }

  async listServersWithStatus(): Promise<ServerWithStatus[]> {
    const servers = this.listServers();
    let containers: DockerContainerSummary[];
    try {
      containers = await this.docker.listContainers({ all: true });
    } catch {
      return servers.map((server) => this.withUnknownStatus(server));
    }
    return servers.map((server) => {
      if (!server.containerId) return { ...server, status: "missing", health: "none" };
      const summary = containers.find(
        (container) =>
          container.Id === server.containerId ||
          container.Id.startsWith(server.containerId ?? "") ||
          (server.containerId ?? "").startsWith(container.Id),
      );
      if (!summary) return { ...server, status: "missing", health: "none" };
      return {
        ...server,
        status: normalizeContainerStatus(summary.State),
        health: healthFromSummaryStatus(summary.Status),
      };
    });
  }

  async getServerWithStatus(id: string): Promise<ServerWithStatus> {
    const server = this.getServer(id);
    if (!server.containerId) return { ...server, status: "missing", health: "none" };
    try {
      const inspect = await this.docker.inspectContainer(server.containerId);
      const status = normalizeContainerStatus(
        inspect.State.Status ?? (inspect.State.Running ? "running" : "exited"),
      );
      return {
        ...server,
        status,
        health: normalizeHealth(inspect.State.Health?.Status),
      };
    } catch (error) {
      if (isDockerNotFound(error)) return { ...server, status: "missing", health: "none" };
      return this.withUnknownStatus(server);
    }
  }

  private withUnknownStatus(server: ServerRecord): ServerWithStatus {
    if (!server.containerId) return { ...server, status: "missing", health: "none" };
    return { ...server, status: "unknown", health: "none" };
  }

  async listUnmanagedContainers() {
    const containers = await this.docker.listContainers({ all: true });
    return containers.filter(
      (container) =>
        container.Image.startsWith(BEDROCK_IMAGE) && container.Labels?.[MANAGED_LABEL] !== "true",
    );
  }

  async createServer(input: CreateServerInput): Promise<ServerRecord> {
    if (!input.name.trim())
      throw new HttpError(400, "INVALID_NAME", "Server name must not be blank");
    const containers = await this.docker.listContainers({ all: true });
    const livePorts = extractPublishedHostPorts(containers);
    const now = Date.now();
    const id = randomUUID();
    let record: ServerRecord;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM servers WHERE name = ?").get(input.name)) {
        throw new HttpError(409, "NAME_CONFLICT", `Server name ${input.name} is already in use`);
      }
      const gamePort =
        input.gamePort ??
        allocateGamePort(this.db, {
          liveDockerTcpPorts: livePorts.tcp,
          liveDockerUdpPorts: livePorts.udp,
        });
      this.validateGamePort(gamePort, { livePorts });
      const udpStart =
        input.udpStart ??
        allocateUdpBlock(this.db, {
          gamePort,
          liveDockerUdpPorts: livePorts.udp,
        });
      if (input.udpStart !== undefined) {
        validateUdpBlock(udpStart, {
          existingServers: this.existingServerPorts(),
          gamePort,
          liveDockerUdpPorts: livePorts.udp,
        });
      }
      record = {
        id,
        name: input.name,
        containerId: null,
        version: input.version ?? "LATEST",
        memoryMb: input.memoryMb ?? 2048,
        gamePort,
        udpStart,
        transport: input.transport ?? "nethernet",
        healthcheck: input.healthcheck ?? DEFAULT_HEALTHCHECK,
        createdAt: now,
        updatedAt: now,
      };
      this.insertServer(record);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    const serverDir = this.serverDataDir(id);
    const hostPath = this.hostServerPath(id);
    let createdContainerId: string | undefined;
    try {
      await mkdir(serverDir, { recursive: true });
      await this.writeServerProperties(record);
      createdContainerId = await this.createManagedContainer(record, hostPath);
      this.setContainerId(id, createdContainerId);
      record = this.getServer(id);
      if (input.start !== false) await this.docker.startContainer(createdContainerId);
    } catch (error) {
      if (createdContainerId) {
        await this.docker
          .removeContainer(createdContainerId, { force: true })
          .catch(() => undefined);
      }
      this.db.prepare("DELETE FROM servers WHERE id = ?").run(id);
      await rm(serverDir, { recursive: true, force: true });
      throw error;
    }
    this.hub.publish({ type: "server:updated", serverId: id });
    return record;
  }

  async startServer(id: string): Promise<void> {
    await this.withServerLock(id, async () => {
      const server = this.getServer(id);
      if (!server.containerId)
        throw new HttpError(409, "CONTAINER_MISSING", "Server has no container");
      await this.docker.startContainer(server.containerId);
      this.hub.publish({
        type: "server:status",
        serverId: id,
        status: "running",
        containerId: server.containerId,
      });
    });
  }

  async stopServer(id: string): Promise<void> {
    await this.withServerLock(id, async () => {
      const server = this.getServer(id);
      if (!server.containerId)
        throw new HttpError(409, "CONTAINER_MISSING", "Server has no container");
      await this.docker.stopContainer(server.containerId);
      this.hub.publish({
        type: "server:status",
        serverId: id,
        status: "stopped",
        containerId: server.containerId,
      });
    });
  }

  async restartServer(id: string): Promise<void> {
    await this.withServerLock(id, async () => {
      const server = this.getServer(id);
      if (!server.containerId)
        throw new HttpError(409, "CONTAINER_MISSING", "Server has no container");
      await this.docker.restartContainer(server.containerId);
      this.hub.publish({
        type: "server:status",
        serverId: id,
        status: "running",
        containerId: server.containerId,
      });
    });
  }

  async recreateContainer(id: string): Promise<ServerRecord> {
    return this.recreateWithUpdates(id, {});
  }

  renameServer(id: string, name: string): Promise<ServerRecord> {
    if (!name.trim()) throw new HttpError(400, "INVALID_NAME", "Server name must not be blank");
    if (this.db.prepare("SELECT 1 FROM servers WHERE name = ? AND id != ?").get(name, id)) {
      throw new HttpError(409, "NAME_CONFLICT", `Server name ${name} is already in use`);
    }
    return this.recreateWithUpdates(id, { name });
  }

  updateVersion(id: string, version: string): Promise<ServerRecord> {
    if (!version.trim()) throw new HttpError(400, "INVALID_VERSION", "Version must not be blank");
    return this.recreateWithUpdates(id, { version });
  }

  updateMemory(id: string, memoryMb: number): Promise<ServerRecord> {
    if (!Number.isInteger(memoryMb) || memoryMb < 128 || memoryMb > 1_048_576) {
      throw new HttpError(
        400,
        "INVALID_MEMORY",
        "memoryMb must be an integer between 128 and 1048576",
      );
    }
    return this.recreateWithUpdates(id, { memoryMb });
  }

  async updatePort(id: string, gamePort: number, udpStart?: number): Promise<ServerRecord> {
    const server = this.getServer(id);
    const containers = await this.docker.listContainers({ all: true });
    const excluded = new Set(server.containerId ? [server.containerId] : []);
    const livePorts = extractPublishedHostPorts(containers, excluded);
    this.validateGamePort(gamePort, { livePorts, excludeServerId: id });
    const nextUdpStart = udpStart ?? server.udpStart;
    validateUdpBlock(nextUdpStart, {
      existingServers: this.existingServerPorts(),
      excludeServerId: id,
      gamePort,
      liveDockerUdpPorts: livePorts.udp,
    });
    return this.recreateWithUpdates(id, {
      gamePort,
      ...(udpStart === undefined ? {} : { udpStart }),
    });
  }

  updateTransport(id: string, transport: "nethernet" | "raknet"): Promise<ServerRecord> {
    return this.recreateWithUpdates(id, { transport });
  }

  updateHealthcheck(id: string, healthcheck: HealthcheckConfig): Promise<ServerRecord> {
    return this.recreateWithUpdates(id, { healthcheck });
  }

  private async recreateWithUpdates(
    id: string,
    updates: Partial<Omit<ServerRecord, "id" | "containerId" | "createdAt" | "updatedAt">>,
  ): Promise<ServerRecord> {
    return this.withServerLock(id, async () => {
      const current = this.getServer(id);
      const next: ServerRecord = { ...current, ...updates, updatedAt: Date.now() };
      let wasRunning = false;
      if (current.containerId) {
        try {
          const inspect = await this.docker.inspectContainer(current.containerId);
          wasRunning = inspect.State.Running === true;
          if (wasRunning) await this.docker.stopContainer(current.containerId);
          await this.docker.removeContainer(current.containerId, { force: true });
        } catch (error) {
          if (!isDockerNotFound(error)) throw error;
        }
      }
      await mkdir(this.serverDataDir(id), { recursive: true });
      await this.writeServerProperties(next);
      const containerId = await this.createManagedContainer(next, this.hostServerPath(id));
      this.updateServerRow(next, containerId);
      if (wasRunning) await this.docker.startContainer(containerId);
      this.hub.publish({ type: "server:updated", serverId: id });
      return this.getServer(id);
    });
  }

  async getConfig(id: string): Promise<{ content: string; properties: Record<string, string> }> {
    this.getServer(id);
    const content = await this.readProperties(id);
    return { content, properties: parseServerProperties(content) };
  }

  async updateConfig(
    id: string,
    body: { properties?: Record<string, string>; content?: string },
  ): Promise<{ content: string; properties: Record<string, string> }> {
    return this.withServerLock(id, async () => {
      this.getServer(id);
      const content =
        body.content ??
        updateServerProperties(await this.readProperties(id), {
          set: body.properties ?? {},
        });
      await mkdir(path.dirname(this.propertiesPath(id)), { recursive: true });
      await writeFile(this.propertiesPath(id), content, "utf8");
      this.hub.publish({ type: "server:updated", serverId: id });
      return { content, properties: parseServerProperties(content) };
    });
  }

  getHealthcheck(id: string): HealthcheckConfig {
    return this.getServer(id).healthcheck;
  }

  async getLogs(id: string, tail?: number): Promise<DockerLogChunk[]> {
    const server = this.getServer(id);
    if (!server.containerId)
      throw new HttpError(409, "CONTAINER_MISSING", "Server has no container");
    return this.docker.getContainerLogs(server.containerId, { tail: tail ?? 100 });
  }

  async deleteServer(id: string, options: { deleteData?: boolean } = {}): Promise<void> {
    await this.withServerLock(id, async () => {
      const server = this.getServer(id);
      if (server.containerId) {
        try {
          const inspect = await this.docker.inspectContainer(server.containerId);
          if (inspect.State.Running) await this.docker.stopContainer(server.containerId);
          await this.docker.removeContainer(server.containerId, { force: true });
        } catch (error) {
          if (!isDockerNotFound(error)) throw error;
        }
      }
      this.db.prepare("DELETE FROM servers WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(`server_host_path.${id}`);
      if (options.deleteData) await rm(this.serverDataDir(id), { recursive: true, force: true });
      this.hub.publish({ type: "server:updated", serverId: id });
    });
  }

  async importServer(input: { containerId: string; name?: string }): Promise<ServerRecord> {
    const inspect = await this.docker.inspectContainer(input.containerId);
    const image = inspect.Config.Image ?? inspect.Image ?? "";
    if (!image.startsWith(BEDROCK_IMAGE)) {
      throw new HttpError(
        400,
        "NOT_BEDROCK_CONTAINER",
        "Container is not an itzg/minecraft-bedrock-server container",
      );
    }
    if (inspect.Config.Labels?.[MANAGED_LABEL] === "true") {
      throw new HttpError(409, "CONTAINER_ALREADY_MANAGED", "Container is already managed");
    }
    const name = input.name ?? inspect.Name.replace(/^\//, "");
    if (!name.trim()) throw new HttpError(400, "INVALID_NAME", "Server name must not be blank");
    if (this.db.prepare("SELECT 1 FROM servers WHERE name = ?").get(name)) {
      throw new HttpError(409, "NAME_CONFLICT", `Server name ${name} is already in use`);
    }
    const containers = await this.docker.listContainers({ all: true });
    const livePorts = extractPublishedHostPorts(containers, new Set([inspect.Id]));
    const id = randomUUID();
    const now = Date.now();
    const gamePort =
      this.extractGamePort(inspect) ??
      allocateGamePort(this.db, {
        liveDockerTcpPorts: livePorts.tcp,
        liveDockerUdpPorts: livePorts.udp,
      });
    this.validateGamePort(gamePort, { livePorts });
    const udpStart = allocateUdpBlock(this.db, {
      gamePort,
      liveDockerUdpPorts: livePorts.udp,
    });
    const environment = inspect.Config.Env ?? [];
    const version =
      environment.find((entry) => entry.startsWith("VERSION="))?.slice("VERSION=".length) ||
      "LATEST";
    const memoryMb = inspect.HostConfig.Memory
      ? Math.floor(inspect.HostConfig.Memory / 1024 / 1024)
      : 2048;
    const bindPath = this.extractDataBind(inspect);
    const hostPath = bindPath ?? this.hostServerPath(id);
    const record: ServerRecord = {
      id,
      name,
      containerId: null,
      version,
      memoryMb,
      gamePort,
      udpStart,
      transport: "nethernet",
      healthcheck: DEFAULT_HEALTHCHECK,
      createdAt: now,
      updatedAt: now,
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.insertServer(record);
      if (bindPath) {
        this.db
          .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
          .run(`server_host_path.${id}`, bindPath);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const wasRunning = inspect.State.Running === true;
    try {
      if (wasRunning) await this.docker.stopContainer(inspect.Id);
      await this.docker.removeContainer(inspect.Id, { force: true });
      if (!bindPath) await mkdir(this.serverDataDir(id), { recursive: true });
      await this.writeServerProperties(record);
      const containerId = await this.createManagedContainer(record, hostPath);
      this.setContainerId(id, containerId);
      if (wasRunning) await this.docker.startContainer(containerId);
    } catch (error) {
      this.db.prepare("DELETE FROM servers WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(`server_host_path.${id}`);
      throw error;
    }
    this.hub.publish({ type: "server:updated", serverId: id });
    return this.getServer(id);
  }

  private existingServerPorts(): Array<{ id: string; gamePort: number; udpStart: number }> {
    return this.db
      .prepare("SELECT id, game_port, udp_start FROM servers")
      .all()
      .map((row) => ({
        id: String(row.id),
        gamePort: Number(row.game_port),
        udpStart: Number(row.udp_start),
      }));
  }

  private validateGamePort(
    gamePort: number,
    options: {
      livePorts: { tcp: Set<number>; udp: Set<number> };
      excludeServerId?: string;
    },
  ): void {
    if (!Number.isInteger(gamePort) || gamePort < 1024 || gamePort > 65535) {
      throw new HttpError(
        400,
        "INVALID_GAME_PORT",
        "gamePort must be an integer between 1024 and 65535",
      );
    }
    for (const server of this.existingServerPorts()) {
      if (server.id === options.excludeServerId) continue;
      const udpEnd = server.udpStart + 15;
      if (server.gamePort === gamePort || (gamePort >= server.udpStart && gamePort <= udpEnd)) {
        throw new HttpError(409, "PORT_CONFLICT", `Game port conflicts with server ${server.id}`);
      }
    }
    if (options.livePorts.tcp.has(gamePort) || options.livePorts.udp.has(gamePort)) {
      throw new HttpError(
        409,
        "PORT_CONFLICT",
        `Game port ${gamePort} is already published in Docker`,
      );
    }
  }

  private insertServer(server: ServerRecord): void {
    this.db
      .prepare(
        `INSERT INTO servers (
        id, name, container_id, version, memory_mb, game_port, udp_start,
        transport, healthcheck_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        server.id,
        server.name,
        server.containerId,
        server.version,
        server.memoryMb,
        server.gamePort,
        server.udpStart,
        server.transport,
        JSON.stringify(server.healthcheck),
        server.createdAt,
        server.updatedAt,
      );
  }

  private updateServerRow(server: ServerRecord, containerId: string): void {
    this.db
      .prepare(
        `UPDATE servers SET
        name = ?, container_id = ?, version = ?, memory_mb = ?, game_port = ?, udp_start = ?,
        transport = ?, healthcheck_json = ?, updated_at = ?
       WHERE id = ?`,
      )
      .run(
        server.name,
        containerId,
        server.version,
        server.memoryMb,
        server.gamePort,
        server.udpStart,
        server.transport,
        JSON.stringify(server.healthcheck),
        server.updatedAt,
        server.id,
      );
  }

  private setContainerId(id: string, containerId: string): void {
    this.db
      .prepare("UPDATE servers SET container_id = ?, updated_at = ? WHERE id = ?")
      .run(containerId, Date.now(), id);
  }

  private async createManagedContainer(server: ServerRecord, hostPath: string): Promise<string> {
    const spec = buildContainerSpec(server, hostPath);
    try {
      return (await this.docker.createContainer(server.name, spec)).Id;
    } catch (error) {
      if (!isDockerNotFound(error)) throw error;
      await this.docker.pullImage(BEDROCK_IMAGE, "latest");
      return (await this.docker.createContainer(server.name, spec)).Id;
    }
  }

  private serverDataDir(id: string): string {
    return path.join(this.config.dataDir, "servers", id);
  }

  private hostServerPath(id: string): string {
    return (
      (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(`server_host_path.${id}`)
        ?.value as string) ?? path.join(this.hostDataDir, "servers", id)
    );
  }

  private propertiesPath(id: string): string {
    const override = this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(`server_host_path.${id}`)?.value;
    if (typeof override === "string" && override) return path.join(override, "server.properties");
    return path.join(this.serverDataDir(id), "server.properties");
  }

  private async readProperties(id: string): Promise<string> {
    const file = this.propertiesPath(id);
    if (!existsSync(file)) return "";
    return readFile(file, "utf8");
  }

  private async writeServerProperties(server: ServerRecord): Promise<void> {
    const settings = this.getSettings();
    const current = await this.readProperties(server.id);
    await mkdir(path.dirname(this.propertiesPath(server.id)), { recursive: true });
    const content = updateServerProperties(current, {
      set: {
        "server-name": server.name,
        "server-port": String(server.gamePort),
        transport: server.transport,
      },
      udpPorts: {
        start: server.udpStart,
        publicIp: settings.public_ip,
      },
      defaultTransport: server.transport,
    });
    await writeFile(this.propertiesPath(server.id), content, "utf8");
  }

  private extractGamePort(inspect: DockerContainerInspect): number | undefined {
    const bindings = inspect.HostConfig.PortBindings ?? {};
    for (const [containerPort, binding] of Object.entries(bindings)) {
      if (!containerPort.endsWith("/tcp") && !containerPort.endsWith("/udp")) continue;
      const hostPort = binding?.[0]?.HostPort;
      const port = Number(hostPort ?? containerPort.split("/")[0]);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
    }
    for (const containerPort of Object.keys(inspect.Config.ExposedPorts ?? {})) {
      const port = Number(containerPort.split("/")[0]);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
    }
    return undefined;
  }

  private extractDataBind(inspect: DockerContainerInspect): string | undefined {
    const mount = inspect.Mounts?.find((entry) => entry.Destination === "/data" && entry.Source);
    if (mount?.Source) return mount.Source;
    for (const bind of inspect.HostConfig.Binds ?? []) {
      const separator = bind.indexOf(":/data");
      if (separator > 0) return bind.slice(0, separator);
    }
    return undefined;
  }
}
