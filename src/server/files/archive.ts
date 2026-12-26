import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { parseServerProperties } from "../bedrock/properties.ts";
import type { AppConfig } from "../config.ts";
import { DockerApiError, type DockerClient } from "../docker/client.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { HttpError } from "../errors.ts";
import { readFile } from "node:fs/promises";
import { resolveSafePath, sanitizeFilename } from "./sandbox.ts";

function zipMetadataPath(value: string): string {
  return value.split(path.sep).join("/");
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

export async function createZipToFile(options: {
  sourceDir: string;
  relativePaths: string[];
  destZipPath: string;
  comment?: string;
}): Promise<{ size: number; fileCount: number }> {
  const zip = new yazl.ZipFile();
  let fileCount = 0;
  const seenDirectories = new Set<string>();
  const canonicalSource = await realpath(options.sourceDir);

  async function addPath(
    relativePath: string,
    metadataPath: string,
    skipEscapingSymlink = false,
  ): Promise<void> {
    let absolute: string;
    try {
      absolute = await resolveSafePath(canonicalSource, relativePath);
    } catch (error) {
      if (skipEscapingSymlink && error instanceof HttpError && error.code === "SYMLINK_ESCAPE") {
        return;
      }
      throw error;
    }
    const entryStat = await lstat(absolute);
    let effectiveStat = entryStat;
    let effectivePath = absolute;
    if (entryStat.isSymbolicLink()) {
      const resolved = await realpath(absolute);
      if (!isInside(canonicalSource, resolved)) return;
      effectivePath = resolved;
      effectiveStat = await stat(resolved);
    }
    if (effectiveStat.isDirectory()) {
      const realDirectory = await realpath(effectivePath);
      if (seenDirectories.has(realDirectory)) return;
      seenDirectories.add(realDirectory);
      if (metadataPath) zip.addEmptyDirectory(zipMetadataPath(metadataPath));
      for (const child of await readdir(effectivePath)) {
        await addPath(
          relativePath ? path.join(relativePath, child) : child,
          metadataPath ? path.join(metadataPath, child) : child,
          true,
        );
      }
      return;
    }
    if (!effectiveStat.isFile() || !metadataPath) return;
    zip.addFile(effectivePath, zipMetadataPath(metadataPath));
    fileCount += 1;
  }

  const inputs = options.relativePaths.length > 0 ? options.relativePaths : [""];
  for (const relativePath of inputs) {
    const normalized = relativePath === "." ? "" : relativePath;
    await addPath(normalized, normalized);
  }
  await mkdir(path.dirname(options.destZipPath), { recursive: true });
  zip.end(
    options.comment === undefined
      ? undefined
      : { forceZip64Format: false, comment: options.comment },
  );
  await pipeline(zip.outputStream, createWriteStream(options.destZipPath));
  return { size: (await stat(options.destZipPath)).size, fileCount };
}

class TotalByteLimiter extends Transform {
  private readonly state: { bytes: number; maxBytes: number };

  constructor(state: { bytes: number; maxBytes: number }) {
    super();
    this.state = state;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.state.bytes += chunk.length;
    if (this.state.bytes > this.state.maxBytes) {
      callback(
        new HttpError(413, "ARCHIVE_TOO_LARGE", "Archive exceeds the extraction size limit"),
      );
      return;
    }
    callback(undefined, chunk);
  }
}

function openZip(zipPath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true }, (error, zip) => {
      if (error || !zip) reject(error ?? new Error("Unable to open zip archive"));
      else resolve(zip);
    });
  });
}

function nextEntry(zip: ZipFile): Promise<Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zip.off("entry", onEntry);
      zip.off("end", onEnd);
      zip.off("error", onError);
    };
    const onEntry = (entry: Entry) => {
      cleanup();
      resolve(entry);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    zip.once("entry", onEntry);
    zip.once("end", onEnd);
    zip.once("error", onError);
    zip.readEntry();
  });
}

export async function extractZipSafely(options: {
  zipPath: string;
  destDir: string;
  maxTotalBytes?: number;
  maxEntries?: number;
}): Promise<{ extractedCount: number; totalBytes: number }> {
  const maxEntries = options.maxEntries ?? 10_000;
  const state = { bytes: 0, maxBytes: options.maxTotalBytes ?? 2 * 1024 * 1024 * 1024 };
  await mkdir(options.destDir, { recursive: true });
  const zip = await openZip(options.zipPath);
  let extractedCount = 0;
  let entries = 0;
  try {
    for (;;) {
      let entry: Entry | null;
      try {
        entry = await nextEntry(zip);
      } catch (error) {
        if (error instanceof Error && error.message.includes("invalid relative path")) {
          throw new HttpError(400, "INVALID_PATH", "Archive entry path is invalid");
        }
        throw error;
      }
      if (!entry) break;
      entries += 1;
      if (entries > maxEntries) {
        throw new HttpError(413, "ARCHIVE_TOO_MANY_ENTRIES", "Archive contains too many entries");
      }
      let target: string;
      try {
        target = await resolveSafePath(options.destDir, entry.fileName);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "INVALID_PATH", "Archive entry path is invalid");
      }
      if (entry.fileName.endsWith("/")) {
        await mkdir(target, { recursive: true });
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true });
      const input = await zip.openReadStreamPromise(entry);
      await pipeline(input, new TotalByteLimiter(state), createWriteStream(target));
      extractedCount += 1;
    }
  } finally {
    zip.close();
  }
  return { extractedCount, totalBytes: state.bytes };
}

function encodeBackupComment(worldName: string): string {
  return JSON.stringify({ format: "mbsm-world-backup-v1", worldName });
}

function decodeBackupComment(comment: string): string | undefined {
  try {
    const parsed = JSON.parse(comment) as { format?: string; worldName?: unknown };
    if (parsed.format === "mbsm-world-backup-v1" && typeof parsed.worldName === "string") {
      return parsed.worldName;
    }
  } catch {}
  return undefined;
}

async function readBackupComment(zipPath: string): Promise<string | undefined> {
  let zip: ZipFile | undefined;
  try {
    zip = await openZip(zipPath);
    return decodeBackupComment(zip.comment);
  } catch {
    return undefined;
  } finally {
    zip?.close();
  }
}

export interface BackupInfo {
  id: string;
  filename: string;
  worldName: string;
  size: number;
  createdAt: number;
}

function assertBackupId(backupId: string): void {
  if (!/^[A-Za-z0-9._-]+\.zip$/.test(backupId)) {
    throw new HttpError(400, "INVALID_BACKUP_ID", "Backup id is invalid");
  }
}

function assertWorldName(worldName: string): void {
  if (
    !worldName ||
    worldName === "." ||
    worldName === ".." ||
    worldName.includes("/") ||
    worldName.includes("\\") ||
    worldName.includes("\0")
  ) {
    throw new HttpError(400, "INVALID_WORLD_NAME", "World name is invalid");
  }
}

function safeWorldFilename(worldName: string): string {
  return sanitizeFilename(worldName.replaceAll(/[^A-Za-z0-9._-]+/g, "_"));
}

export class BackupService {
  private readonly lifecycle: ServerLifecycleService;
  private readonly docker: DockerClient;
  private readonly config: AppConfig;

  constructor(options: {
    lifecycle: ServerLifecycleService;
    docker: DockerClient;
    config: AppConfig;
  }) {
    this.lifecycle = options.lifecycle;
    this.docker = options.docker;
    this.config = options.config;
  }

  private backupDir(serverId: string): string {
    this.lifecycle.getServer(serverId);
    return path.join(this.config.dataDir, "backups", serverId);
  }

  async listBackups(serverId: string): Promise<BackupInfo[]> {
    const directory = this.backupDir(serverId);
    await mkdir(directory, { recursive: true });
    const backups: BackupInfo[] = [];
    for (const filename of await readdir(directory)) {
      if (!/^[A-Za-z0-9._-]+\.zip$/.test(filename)) continue;
      const fileStat = await stat(path.join(directory, filename));
      const timestamp = Number(filename.split("-")[0]);
      const archivePath = path.join(directory, filename);
      backups.push({
        id: filename,
        filename,
        worldName:
          (await readBackupComment(archivePath)) ??
          filename.replace(/^\d+-/, "").replace(/\.zip$/, ""),
        size: fileStat.size,
        createdAt: Number.isFinite(timestamp) ? timestamp : Math.floor(fileStat.mtimeMs),
      });
    }
    return backups.sort((a, b) => b.createdAt - a.createdAt);
  }

  async createBackup(serverId: string, worldName?: string): Promise<BackupInfo> {
    return this.lifecycle.withServerLock(serverId, async () => {
      const serverDir = this.lifecycle.getServerDataDir(serverId);
      const properties = parseServerProperties(
        await readFile(path.join(serverDir, "server.properties"), "utf8").catch(() => ""),
      );
      const world = worldName ?? properties["level-name"] ?? "Bedrock level";
      assertWorldName(world);
      const worldDir = await resolveSafePath(serverDir, path.join("worlds", world));
      const worldStat = await stat(worldDir).catch(() => undefined);
      if (!worldStat?.isDirectory()) {
        throw new HttpError(404, "WORLD_NOT_FOUND", `World ${world} was not found`);
      }
      const backupDirectory = this.backupDir(serverId);
      await mkdir(backupDirectory, { recursive: true });
      let createdAt = Date.now();
      const safeWorld = safeWorldFilename(world);
      while (await exists(path.join(backupDirectory, `${createdAt}-${safeWorld}.zip`))) {
        createdAt += 1;
      }
      const filename = `${createdAt}-${safeWorld}.zip`;
      const tempPath = path.join(this.config.dataDir, ".tmp", `backup-${randomUUID()}.zip`);
      await mkdir(path.dirname(tempPath), { recursive: true });
      let result: { size: number; fileCount: number };
      try {
        result = await createZipToFile({
          sourceDir: worldDir,
          relativePaths: [],
          destZipPath: tempPath,
          comment: encodeBackupComment(world),
        });
      } catch (error) {
        await rm(tempPath, { force: true });
        throw error;
      }
      if (result.fileCount === 0) {
        await rm(tempPath, { force: true });
        throw new HttpError(400, "INVALID_WORLD_BACKUP", "World directory is empty");
      }
      const destination = path.join(backupDirectory, filename);
      await rename(tempPath, destination);
      return {
        id: filename,
        filename,
        worldName: world,
        size: result.size,
        createdAt,
      };
    });
  }

  async restoreBackup(
    serverId: string,
    backupId: string,
    options: { worldName?: string } = {},
  ): Promise<{ worldName: string }> {
    assertBackupId(backupId);
    const backupDirectory = this.backupDir(serverId);
    const zipPath = await resolveSafePath(backupDirectory, backupId);
    if (!(await stat(zipPath).catch(() => undefined))?.isFile()) {
      throw new HttpError(404, "BACKUP_NOT_FOUND", `Backup ${backupId} was not found`);
    }
    const staging = path.join(this.config.dataDir, ".tmp", `restore-${randomUUID()}`);
    try {
      try {
        await extractZipSafely({ zipPath, destDir: staging });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "INVALID_WORLD_BACKUP", "Backup archive could not be read");
      }
      const hasWorldMarker = async (directory: string) =>
        (await exists(path.join(directory, "level.dat"))) ||
        (await exists(path.join(directory, "levelname.txt")));
      let worldRoot = staging;
      if (!(await hasWorldMarker(staging))) {
        const entries = await readdir(staging);
        if (entries.length === 1) {
          const candidate = path.join(staging, entries[0]);
          if ((await stat(candidate)).isDirectory() && (await hasWorldMarker(candidate))) {
            worldRoot = candidate;
          }
        }
      }
      if (!(await hasWorldMarker(worldRoot))) {
        throw new HttpError(
          400,
          "INVALID_WORLD_BACKUP",
          "Archive does not contain a Bedrock world",
        );
      }
      const backups = await this.listBackups(serverId);
      const archivedWorldName = await readFile(path.join(worldRoot, "levelname.txt"), "utf8")
        .then((value) => value.trim())
        .catch(() => "");
      const commentWorldName = await readBackupComment(zipPath);
      const targetWorld =
        options.worldName ??
        commentWorldName ??
        archivedWorldName ??
        backups.find((backup) => backup.id === backupId)?.worldName ??
        "Restored world";
      assertWorldName(targetWorld);
      await this.lifecycle.withServerLock(serverId, async () => {
        const server = this.lifecycle.getServer(serverId);
        const serverDir = this.lifecycle.getServerDataDir(serverId);
        const worldsDir = path.join(serverDir, "worlds");
        await mkdir(worldsDir, { recursive: true });
        const target = await resolveSafePath(worldsDir, targetWorld);
        let wasRunning = false;
        if (server.containerId) {
          try {
            wasRunning =
              (await this.docker.inspectContainer(server.containerId)).State.Running === true;
          } catch (error) {
            if (error instanceof DockerApiError && error.statusCode === 404) wasRunning = false;
            else throw error;
          }
          if (wasRunning) await this.docker.stopContainer(server.containerId);
        }
        const oldWorld = path.join(this.config.dataDir, ".tmp", `old-world-${randomUUID()}`);
        let movedOld = false;
        try {
          if (await exists(target)) {
            await rename(target, oldWorld);
            movedOld = true;
          }
          await rename(worldRoot, target);
          if (movedOld) await rm(oldWorld, { recursive: true, force: true });
        } catch (error) {
          if (movedOld && !(await exists(target)))
            await rename(oldWorld, target).catch(() => undefined);
          throw error;
        } finally {
          if (wasRunning && server.containerId)
            await this.docker.startContainer(server.containerId);
        }
      });
      return { worldName: targetWorld };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async deleteBackup(serverId: string, backupId: string): Promise<void> {
    assertBackupId(backupId);
    const zipPath = await resolveSafePath(this.backupDir(serverId), backupId);
    await rm(zipPath, { force: true });
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}
