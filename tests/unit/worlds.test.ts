import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { updateServerProperties } from "../../src/server/bedrock/properties.ts";
import { WorldService } from "../../src/server/bedrock/worlds.ts";
import { createServiceHarness, type ServiceHarness } from "../helpers/service_harness.ts";

async function createWorld(serverDir: string, folder: string, displayName = folder, size = 5) {
  const directory = path.join(serverDir, "worlds", folder);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "level.dat"), "x".repeat(size));
  await writeFile(path.join(directory, "levelname.txt"), displayName);
  return directory;
}

describe("WorldService", () => {
  let harness: ServiceHarness;
  beforeEach(async () => {
    harness = await createServiceHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  function service() {
    return new WorldService({
      lifecycle: harness.lifecycle,
      docker: harness.docker,
      hub: harness.hub,
    });
  }

  it("lists worlds with display names, sizes, markers, and active detection", async () => {
    const server = await harness.lifecycle.createServer({ name: "world-list", start: false });
    const serverDir = harness.lifecycle.getServerDataDir(server.id);
    await createWorld(serverDir, "Bedrock level", "Display Name", 11);
    await createWorld(serverDir, "Other", "Other Display", 7);
    const result = await service().listWorlds(server.id);
    expect(result.activeWorld).toBe("Bedrock level");
    expect(result.worlds).toHaveLength(2);
    expect(result.worlds.find((world) => world.folder === "Bedrock level")).toMatchObject({
      name: "Display Name",
      active: true,
      hasLevelDat: true,
    });
    expect(
      result.worlds.find((world) => world.folder === "Bedrock level")?.sizeBytes,
    ).toBeGreaterThanOrEqual(11);
  });

  it("switches worlds losslessly and restarts a running container", async () => {
    const server = await harness.lifecycle.createServer({ name: "world-switch" });
    const serverDir = harness.lifecycle.getServerDataDir(server.id);
    await createWorld(serverDir, "Bedrock level", "Original");
    await createWorld(serverDir, "Next World", "Next");
    const propertiesPath = path.join(serverDir, "server.properties");
    const original = `# keep me\r\n${await readFile(propertiesPath, "utf8")}`;
    await writeFile(propertiesPath, original);
    const result = await service().enableWorld(server.id, "Next World");
    expect(result).toEqual({ activeWorld: "Next World", restarted: true });
    const updated = await readFile(propertiesPath, "utf8");
    expect(updated).toContain("# keep me");
    expect(updated).toContain("level-name=Next World");
    expect(updated).toContain("\r\n");
    expect(harness.mock.getContainer(server.containerId ?? "")?.running).toBe(true);
  });

  it("rejects deleting the active world while running but allows inactive or stopped active worlds", async () => {
    const server = await harness.lifecycle.createServer({ name: "world-delete" });
    const serverDir = harness.lifecycle.getServerDataDir(server.id);
    await createWorld(serverDir, "Bedrock level", "Active");
    await createWorld(serverDir, "Inactive", "Inactive");
    await expect(service().deleteWorld(server.id, "Bedrock level")).rejects.toMatchObject({
      status: 409,
      code: "WORLD_ACTIVE_RUNNING",
    });
    await expect(service().deleteWorld(server.id, "Inactive")).resolves.toBeUndefined();

    const stopped = await harness.lifecycle.createServer({ name: "world-stopped", start: false });
    const stoppedDir = harness.lifecycle.getServerDataDir(stopped.id);
    await createWorld(stoppedDir, "Bedrock level", "Stopped Active");
    await expect(service().deleteWorld(stopped.id, "Bedrock level")).resolves.toBeUndefined();
  });

  it("uses updateServerProperties-compatible level-name keys", async () => {
    const server = await harness.lifecycle.createServer({ name: "world-key", start: false });
    const serverDir = harness.lifecycle.getServerDataDir(server.id);
    await createWorld(serverDir, "Target", "Target");
    await service().enableWorld(server.id, "Target");
    const content = await readFile(path.join(serverDir, "server.properties"), "utf8");
    expect(updateServerProperties(content, { set: {} })).toContain("level-name=Target");
  });
});
