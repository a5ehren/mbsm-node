import { describe, expect, it } from "vite-plus/test";
import {
  parseListCommandOutput,
  PlayerService,
  sanitizeCommand,
  sanitizePlayerName,
} from "../../src/server/bedrock/players.ts";
import type { DockerClient } from "../../src/server/docker/client.ts";
import type { ServerLifecycleService } from "../../src/server/docker/lifecycle.ts";
import { RealtimeHub } from "../../src/server/realtime/hub.ts";

describe("player list parser and sanitizers", () => {
  it("parses empty, single, multi-player, and timestamp-prefixed output", () => {
    expect(parseListCommandOutput("There are 0/10 players online:")).toEqual({
      online: 0,
      max: 10,
      names: [],
    });
    expect(parseListCommandOutput("There are 1/10 players online:\nSteve")).toEqual({
      online: 1,
      max: 10,
      names: ["Steve"],
    });
    expect(
      parseListCommandOutput("[12:00:00 INFO] There are 2/10 players online:\nSteve, Alex"),
    ).toEqual({ online: 2, max: 10, names: ["Steve", "Alex"] });
  });

  it("rejects unsafe commands and player names", () => {
    expect(sanitizeCommand("list")).toBe("list");
    expect(() => sanitizeCommand("say hi\nop evil")).toThrow();
    expect(() => sanitizeCommand("bad\0cmd")).toThrow();
    expect(() => sanitizeCommand(" ")).toThrow();
    expect(sanitizePlayerName("Steve")).toBe("Steve");
    expect(() => sanitizePlayerName('Bad"Name')).toThrow();
    expect(() => sanitizePlayerName("bad\nname")).toThrow();
    expect(() => sanitizePlayerName("x".repeat(33))).toThrow();
  });
});

describe("PlayerService enrichment", () => {
  function serviceWithFetch(fetchFn: typeof fetch) {
    const lifecycle = {
      getServer: () => ({ containerId: "container" }),
      getServerDataDir: () => "/tmp",
    } as unknown as ServerLifecycleService;
    const docker = {
      execCommand: async () => ({
        exitCode: 0,
        stdout: "There are 1/10 players online:\nSteve",
        stderr: "",
      }),
      getContainerLogs: async () => [],
    } as unknown as DockerClient;
    return new PlayerService({ lifecycle, docker, hub: new RealtimeHub(), fetchFn });
  }

  it("caches mcprofile lookups within the TTL", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ xuid: "123", gamertag: "Steve" }), { status: 200 });
    }) as typeof fetch;
    const service = serviceWithFetch(fetchFn);
    const first = await service.listPlayers("server");
    const second = await service.listPlayers("server");
    expect(calls).toBe(1);
    expect(first.players[0].profile).toMatchObject({ xuid: "123" });
    expect(second.players[0].profile).toMatchObject({ xuid: "123" });
  });

  it("falls back gracefully when profile enrichment fails", async () => {
    const fetchFn = (async () => new Response("error", { status: 500 })) as typeof fetch;
    const service = serviceWithFetch(fetchFn);
    const result = await service.listPlayers("server");
    expect(result.players).toEqual([{ name: "Steve", online: true, profile: null }]);
  });
});
