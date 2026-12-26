import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import {
  allocateGamePort,
  allocateUdpBlock,
  assertValidPublicIp,
  extractPublishedHostPorts,
  validateUdpBlock,
} from "../../src/server/bedrock/nethernet.ts";
import { openDatabase } from "../../src/server/db/client.ts";
import { HttpError } from "../../src/server/errors.ts";

function insertServer(db: DatabaseSync, id: string, gamePort: number, udpStart: number): void {
  db.prepare(
    `INSERT INTO servers (id, name, version, memory_mb, game_port, udp_start, transport, healthcheck_json, created_at, updated_at)
     VALUES (?, ?, 'LATEST', 2048, ?, ?, 'nethernet', '{}', 1, 1)`,
  ).run(id, id, gamePort, udpStart);
}

function expectHttpError(fn: () => void, status: number, code: string): void {
  try {
    fn();
    expect.unreachable("expected HttpError");
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    if (!(error instanceof HttpError)) return;
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
  }
}

describe("NetherNet allocation", () => {
  it("allocates the lowest non-overlapping 16-port block", () => {
    const db = openDatabase(":memory:");
    expect(allocateUdpBlock(db, { gamePort: 19132 })).toBe(20000);
    insertServer(db, "one", 19132, 20000);
    expect(allocateUdpBlock(db, { gamePort: 19133 })).toBe(20016);
    db.close();
  });

  it("skips blocks conflicting with live Docker UDP ports", () => {
    const db = openDatabase(":memory:");
    expect(
      allocateUdpBlock(db, {
        gamePort: 19132,
        liveDockerUdpPorts: new Set([20003]),
      }),
    ).toBe(20016);
    db.close();
  });

  it("validates manual blocks against ranges, game ports, servers, and Docker", () => {
    const existingServers = [{ id: "one", gamePort: 19132, udpStart: 20000 }];
    expect(() => validateUdpBlock(20016, { existingServers, gamePort: 19133 })).not.toThrow();
    expectHttpError(
      () => validateUdpBlock(1000, { existingServers, gamePort: 19133 }),
      400,
      "INVALID_UDP_BLOCK",
    );
    expectHttpError(
      () => validateUdpBlock(20008, { existingServers, gamePort: 19133 }),
      409,
      "PORT_CONFLICT",
    );
    expectHttpError(
      () => validateUdpBlock(20016, { existingServers, gamePort: 20020 }),
      409,
      "PORT_CONFLICT",
    );
    expectHttpError(
      () =>
        validateUdpBlock(20016, {
          existingServers,
          gamePort: 19133,
          liveDockerUdpPorts: new Set([20031]),
        }),
      409,
      "PORT_CONFLICT",
    );
  });

  it("allocates game ports outside DB UDP ranges and live Docker ports", () => {
    const db = openDatabase(":memory:");
    insertServer(db, "one", 19132, 19133);
    expect(allocateGamePort(db)).toBe(19149);
    expect(
      allocateGamePort(db, {
        liveDockerTcpPorts: new Set([19149]),
        liveDockerUdpPorts: new Set([19150]),
      }),
    ).toBe(19151);
    db.close();
  });

  it("extracts published TCP and UDP host ports", () => {
    const ports = extractPublishedHostPorts([
      {
        Id: "a",
        Names: [],
        Image: "img",
        State: "running",
        Status: "Up",
        Ports: [
          { PrivatePort: 1, PublicPort: 19132, Type: "tcp" },
          { PrivatePort: 2, PublicPort: 20000, Type: "udp" },
          { PrivatePort: 3, Type: "udp" },
        ],
      },
    ]);
    expect([...ports.tcp]).toEqual([19132]);
    expect([...ports.udp]).toEqual([20000]);
  });

  it("validates public IPv4 input", () => {
    expect(() => assertValidPublicIp("")).not.toThrow();
    expect(() => assertValidPublicIp("203.0.113.1")).not.toThrow();
    expectHttpError(() => assertValidPublicIp("not-an-ip"), 400, "INVALID_PUBLIC_IP");
  });
});
