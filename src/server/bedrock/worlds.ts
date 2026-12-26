import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DockerApiError, type DockerClient } from "../docker/client.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { HttpError } from "../errors.ts";
import { resolveSafePath } from "../files/sandbox.ts";
import type { RealtimeHub } from "../realtime/hub.ts";
import { parseServerProperties, updateServerProperties } from "./properties.ts";

export interface WorldInfo {
  name: string;
  folder: string;
  active: boolean;
  sizeBytes: number;
  modifiedAt: number;
  hasLevelDat: boolean;
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function directorySize(root: string): Promise<number> {
  let total = 0;
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        total += (await lstat(absolute)).size;
      }
    }
  }
  await walk(root);
  return total;
}

async function writeTextAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, content, "utf8");
  await rename(temp, file);
}

export class WorldService {
  private readonly lifecycle: ServerLifecycleService;
  private readonly docker: DockerClient;
  private readonly hub: RealtimeHub;

  constructor(options: {
    lifecycle: ServerLifecycleService;
    docker: DockerClient;
    hub: RealtimeHub;
  }) {
    this.lifecycle = options.lifecycle;
    this.docker = options.docker;
    this.hub = options.hub;
  }

  private serverDir(serverId: string): string {
    return this.lifecycle.getServerDataDir(serverId);
  }

  private async activeWorld(serverId: string): Promise<string> {
    const content = await readFile(
      path.join(this.serverDir(serverId), "server.properties"),
      "utf8",
    ).catch(() => "");
    return parseServerProperties(content)["level-name"] || "Bedrock level";
  }

  async listWorlds(serverId: string): Promise<{ activeWorld: string; worlds: WorldInfo[] }> {
    const serverDir = this.serverDir(serverId);
    const activeWorld = await this.activeWorld(serverId);
    const worldsRoot = path.join(serverDir, "worlds");
    const entries = await readdir(worldsRoot, { withFileTypes: true }).catch(() => []);
    const worlds: WorldInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const folder = entry.name;
      const target = await resolveSafePath(worldsRoot, folder, { allowRoot: false });
      const folderStat = await stat(target);
      const displayName = await readFile(path.join(target, "levelname.txt"), "utf8")
        .then((value) => value.trim() || folder)
        .catch(() => folder);
      worlds.push({
        name: displayName,
        folder,
        active: folder === activeWorld,
        sizeBytes: await directorySize(target),
        modifiedAt: Math.floor(folderStat.mtimeMs),
        hasLevelDat: await exists(path.join(target, "level.dat")),
      });
    }
    worlds.sort((a, b) => a.folder.localeCompare(b.folder));
    return { activeWorld, worlds };
  }

  private async existingWorldDirectory(serverId: string, worldFolder: string): Promise<string> {
    if (
      !worldFolder ||
      worldFolder === "." ||
      worldFolder === ".." ||
      worldFolder.includes("/") ||
      worldFolder.includes("\\") ||
      worldFolder.includes("\0")
    ) {
      throw new HttpError(400, "INVALID_PATH", "World name is invalid");
    }
    const worldsRoot = path.join(this.serverDir(serverId), "worlds");
    if (!(await exists(worldsRoot))) {
      throw new HttpError(404, "WORLD_NOT_FOUND", `World ${worldFolder} was not found`);
    }
    const target = await resolveSafePath(worldsRoot, worldFolder, { allowRoot: false });
    if (!(await stat(target).catch(() => undefined))?.isDirectory()) {
      throw new HttpError(404, "WORLD_NOT_FOUND", `World ${worldFolder} was not found`);
    }
    return target;
  }

  private async containerRunning(containerId: string | null): Promise<boolean> {
    if (!containerId) return false;
    try {
      return (await this.docker.inspectContainer(containerId)).State.Running === true;
    } catch (error) {
      if (error instanceof DockerApiError && error.statusCode === 404) return false;
      throw error;
    }
  }

  async enableWorld(
    serverId: string,
    worldFolder: string,
  ): Promise<{ activeWorld: string; restarted: boolean }> {
    return this.lifecycle.withServerLock(serverId, async () => {
      await this.existingWorldDirectory(serverId, worldFolder);
      const serverDir = this.serverDir(serverId);
      const propertiesPath = path.join(serverDir, "server.properties");
      const current = await readFile(propertiesPath, "utf8").catch(() => "");
      await writeTextAtomic(
        propertiesPath,
        updateServerProperties(current, { set: { "level-name": worldFolder } }),
      );
      const server = this.lifecycle.getServer(serverId);
      const running = await this.containerRunning(server.containerId);
      if (running && server.containerId) await this.docker.restartContainer(server.containerId);
      this.hub.publish({ type: "server:updated", serverId });
      return { activeWorld: worldFolder, restarted: running };
    });
  }

  async deleteWorld(serverId: string, worldFolder: string): Promise<void> {
    return this.lifecycle.withServerLock(serverId, async () => {
      const target = await this.existingWorldDirectory(serverId, worldFolder);
      const activeWorld = await this.activeWorld(serverId);
      const server = this.lifecycle.getServer(serverId);
      if (worldFolder === activeWorld && (await this.containerRunning(server.containerId))) {
        throw new HttpError(
          409,
          "WORLD_ACTIVE_RUNNING",
          "Stop the server or switch worlds before deleting the active world",
        );
      }
      await rm(target, { recursive: true, force: true });
      this.hub.publish({ type: "server:updated", serverId });
    });
  }
}
