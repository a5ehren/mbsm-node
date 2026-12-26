import { isIPv4 } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { DockerContainerSummary } from "../docker/client.ts";
import { HttpError } from "../errors.ts";

export const DEFAULT_UDP_RANGE_BASE = 20000;
export const UDP_PORTS_PER_SERVER = 16;

export function assertValidPublicIp(ip: string): void {
  if (ip && !isIPv4(ip)) {
    throw new HttpError(400, "INVALID_PUBLIC_IP", "public_ip must be a valid IPv4 address");
  }
}

export function extractPublishedHostPorts(
  containers: DockerContainerSummary[],
  excludeContainerIds: Set<string> = new Set(),
): { tcp: Set<number>; udp: Set<number> } {
  const tcp = new Set<number>();
  const udp = new Set<number>();
  for (const container of containers) {
    if (excludeContainerIds.has(container.Id)) continue;
    for (const port of container.Ports ?? []) {
      if (port.PublicPort === undefined) continue;
      if (port.Type === "tcp") tcp.add(port.PublicPort);
      if (port.Type === "udp") udp.add(port.PublicPort);
    }
  }
  return { tcp, udp };
}

function overlaps(startA: number, endA: number, startB: number, endB: number): boolean {
  return startA <= endB && startB <= endA;
}

function conflict(message: string): never {
  throw new HttpError(409, "PORT_CONFLICT", message);
}

export function validateUdpBlock(
  udpStart: number,
  options: {
    existingServers: Array<{ id: string; gamePort: number; udpStart: number }>;
    excludeServerId?: string;
    gamePort: number;
    liveDockerUdpPorts?: Set<number>;
  },
): void {
  if (
    !Number.isInteger(udpStart) ||
    udpStart < 1024 ||
    udpStart + UDP_PORTS_PER_SERVER - 1 > 65535
  ) {
    throw new HttpError(
      400,
      "INVALID_UDP_BLOCK",
      "udpStart must be an integer between 1024 and 65520",
    );
  }
  const udpEnd = udpStart + UDP_PORTS_PER_SERVER - 1;
  if (options.gamePort >= udpStart && options.gamePort <= udpEnd) {
    conflict("UDP block overlaps the server's game port");
  }
  for (const server of options.existingServers) {
    if (server.id === options.excludeServerId) continue;
    const otherEnd = server.udpStart + UDP_PORTS_PER_SERVER - 1;
    if (overlaps(udpStart, udpEnd, server.udpStart, otherEnd)) {
      conflict(`UDP block overlaps server ${server.id}`);
    }
    if (server.gamePort >= udpStart && server.gamePort <= udpEnd) {
      conflict(`UDP block overlaps game port of server ${server.id}`);
    }
    if (options.gamePort >= server.udpStart && options.gamePort <= otherEnd) {
      conflict(`Game port overlaps UDP block of server ${server.id}`);
    }
    if (options.gamePort === server.gamePort) {
      conflict(`Game port is already used by server ${server.id}`);
    }
  }
  for (const port of options.liveDockerUdpPorts ?? []) {
    if (port >= udpStart && port <= udpEnd) {
      conflict(`UDP block conflicts with published Docker port ${port}`);
    }
  }
}

function existingServers(
  db: DatabaseSync,
): Array<{ id: string; gamePort: number; udpStart: number }> {
  return db
    .prepare("SELECT id, game_port, udp_start FROM servers")
    .all()
    .map((row) => ({
      id: String(row.id),
      gamePort: Number(row.game_port),
      udpStart: Number(row.udp_start),
    }));
}

export function allocateUdpBlock(
  db: DatabaseSync,
  options: {
    gamePort: number;
    excludeServerId?: string;
    liveDockerUdpPorts?: Set<number>;
    baseOverride?: number;
  },
): number {
  const base =
    options.baseOverride ??
    Number(
      db.prepare("SELECT value FROM settings WHERE key = 'udp_range_base'").get()?.value ??
        DEFAULT_UDP_RANGE_BASE,
    );
  const servers = existingServers(db);
  for (
    let candidate = base;
    candidate + UDP_PORTS_PER_SERVER - 1 <= 65535;
    candidate += UDP_PORTS_PER_SERVER
  ) {
    try {
      validateUdpBlock(candidate, {
        existingServers: servers,
        excludeServerId: options.excludeServerId,
        gamePort: options.gamePort,
        liveDockerUdpPorts: options.liveDockerUdpPorts,
      });
      return candidate;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409) throw error;
    }
  }
  throw new HttpError(409, "NO_UDP_BLOCK_AVAILABLE", "No NetherNet UDP block is available");
}

export function allocateGamePort(
  db: DatabaseSync,
  options: {
    startPort?: number;
    liveDockerTcpPorts?: Set<number>;
    liveDockerUdpPorts?: Set<number>;
  } = {},
): number {
  const forbidden = new Set<number>();
  for (const server of existingServers(db)) {
    forbidden.add(server.gamePort);
    for (let port = server.udpStart; port < server.udpStart + UDP_PORTS_PER_SERVER; port += 1) {
      forbidden.add(port);
    }
  }
  for (const port of options.liveDockerTcpPorts ?? []) forbidden.add(port);
  for (const port of options.liveDockerUdpPorts ?? []) forbidden.add(port);
  for (let candidate = options.startPort ?? 19132; candidate <= 65535; candidate += 1) {
    if (!forbidden.has(candidate)) return candidate;
  }
  throw new HttpError(409, "NO_GAME_PORT_AVAILABLE", "No game port is available");
}
