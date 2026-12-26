import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DockerClient } from "../docker/client.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { HttpError } from "../errors.ts";
import type { RealtimeHub } from "../realtime/hub.ts";

export function sanitizeCommand(command: string): string {
  if (!command.trim() || /[\r\n\0]/.test(command)) {
    throw new HttpError(400, "INVALID_COMMAND", "Command must be a single non-empty line");
  }
  return command;
}

export function sanitizePlayerName(name: string): string {
  if (!name || name.length > 32 || /[\r\n\0"]/.test(name)) {
    throw new HttpError(400, "INVALID_PLAYER_NAME", "Player name is invalid");
  }
  return name;
}

export function parseListCommandOutput(output: string): {
  online: number;
  max: number;
  names: string[];
} {
  const cleaned = output.replaceAll(/\[[\d:. -]+INFO\]/g, "").replaceAll(/\[[^\]]*INFO\]/g, "");
  const match = cleaned.match(/There are (\d+)\/(\d+) players online:?\s*([\s\S]*)/i);
  if (!match) return { online: 0, max: 0, names: [] };
  const remainder = match[3].trim();
  const names = remainder
    ? remainder
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
    : [];
  return { online: Number(match[1]), max: Number(match[2]), names };
}

interface CachedProfile {
  expiresAt: number;
  profile: Record<string, unknown> | null;
}

export class PlayerService {
  private readonly lifecycle: ServerLifecycleService;
  private readonly docker: DockerClient;
  private readonly hub: RealtimeHub;
  private readonly fetchFn: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly profileCache = new Map<string, CachedProfile>();

  constructor(options: {
    lifecycle: ServerLifecycleService;
    docker: DockerClient;
    hub: RealtimeHub;
    fetchFn?: typeof fetch;
    cacheTtlMs?: number;
  }) {
    this.lifecycle = options.lifecycle;
    this.docker = options.docker;
    this.hub = options.hub;
    this.fetchFn = options.fetchFn ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60_000;
  }

  private containerId(serverId: string): string {
    const server = this.lifecycle.getServer(serverId);
    if (!server.containerId)
      throw new HttpError(409, "CONTAINER_MISSING", "Server has no container");
    return server.containerId;
  }

  async sendCommand(serverId: string, command: string) {
    const sanitized = sanitizeCommand(command);
    return this.docker.execCommand(this.containerId(serverId), ["send-command", sanitized]);
  }

  async listPlayers(serverId: string) {
    const result = await this.sendCommand(serverId, "list");
    let output = result.stdout;
    if (!output.toLowerCase().includes("players online")) {
      const logs = await this.docker.getContainerLogs(this.containerId(serverId), { tail: 20 });
      output = logs.map((chunk) => chunk.text).join("");
    }
    const parsed = parseListCommandOutput(output);
    const players = await Promise.all(
      parsed.names.map(async (name) => ({
        name,
        online: true,
        profile: await this.lookupProfile(name),
      })),
    );
    const payload = { online: parsed.online, max: parsed.max, players };
    this.hub.publish({ type: "server:players", serverId, players: payload });
    return payload;
  }

  private async lookupProfile(name: string): Promise<Record<string, unknown> | null> {
    const cached = this.profileCache.get(name);
    if (cached && cached.expiresAt > Date.now()) return cached.profile;
    let profile: Record<string, unknown> | null = null;
    try {
      const response = await this.fetchFn(
        `https://mcprofile.io/api/v1/bedrock/gamertag/${encodeURIComponent(name)}`,
        { signal: AbortSignal.timeout(3_000) },
      );
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        profile = body;
      }
    } catch {}
    this.profileCache.set(name, { expiresAt: Date.now() + this.cacheTtlMs, profile });
    return profile;
  }

  async playerAction(
    serverId: string,
    name: string,
    action: "kick" | "ban" | "op" | "deop",
    reason?: string,
  ) {
    const player = sanitizePlayerName(name);
    const cleanReason = reason === undefined ? undefined : sanitizeCommand(reason);
    const quoted = `"${player}"`;
    if (action === "op" || action === "deop") {
      const result = await this.sendCommand(serverId, `${action} ${quoted}`);
      return result;
    }
    const effectiveReason = action === "ban" ? (cleanReason ?? "Banned") : cleanReason;
    const command = effectiveReason ? `kick ${quoted} ${effectiveReason}` : `kick ${quoted}`;
    const result = await this.sendCommand(serverId, command);
    if (action === "ban") await this.recordBan(serverId, player, effectiveReason ?? "Banned");
    return result;
  }

  private async recordBan(serverId: string, player: string, reason: string): Promise<void> {
    const file = path.join(this.lifecycle.getServerDataDir(serverId), "banned-players.json");
    let entries: Array<Record<string, unknown>> = [];
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) entries = parsed as Array<Record<string, unknown>>;
    } catch {}
    entries = entries.filter((entry) => entry.name !== player);
    entries.push({ name: player, reason, createdAt: Date.now() });
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
    await rename(temp, file);
  }
}
