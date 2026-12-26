import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { HttpError } from "../errors.ts";
import { extractZipSafely } from "../files/archive.ts";
import { resolveSafePath } from "../files/sandbox.ts";
import type { RealtimeHub } from "../realtime/hub.ts";
import { parseServerProperties } from "./properties.ts";

export function stripJsonc(input: string): string {
  let source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (inString) {
      withoutComments += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutComments += char;
      continue;
    }
    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      if (index < source.length) withoutComments += source[index];
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] === "\n") withoutComments += "\n";
        index += 1;
      }
      index += 1;
      continue;
    }
    withoutComments += char;
  }

  let output = "";
  inString = false;
  escaped = false;
  for (let index = 0; index < withoutComments.length; index += 1) {
    const char = withoutComments[index];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === ",") {
      let lookahead = index + 1;
      while (/\s/.test(withoutComments[lookahead] ?? "")) lookahead += 1;
      if (withoutComments[lookahead] === "}" || withoutComments[lookahead] === "]") continue;
    }
    output += char;
  }
  return output;
}

export function parseJsonc<T = unknown>(input: string): T {
  return JSON.parse(stripJsonc(input)) as T;
}

export interface PackManifest {
  uuid: string;
  name: string;
  description: string;
  version: [number, number, number];
  type: "BP" | "RP";
  dependencies: string[];
}

function normalizeVersion(value: unknown): [number, number, number] | null {
  if (Array.isArray(value) && value.length === 3 && value.every((part) => Number.isInteger(part))) {
    return [Number(value[0]), Number(value[1]), Number(value[2])];
  }
  if (typeof value === "string") {
    const match = value.match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (match) return [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  return null;
}

export function parsePackManifest(content: string): PackManifest | null {
  try {
    const manifest = parseJsonc<{
      header?: { uuid?: unknown; name?: unknown; description?: unknown; version?: unknown };
      modules?: Array<{ type?: unknown }>;
      dependencies?: Array<{ uuid?: unknown }>;
    }>(content);
    const header = manifest.header;
    const version = normalizeVersion(header?.version);
    if (!header || typeof header.uuid !== "string" || !header.uuid || !version) return null;
    if (typeof header.name !== "string" || !header.name) return null;
    let type: "BP" | "RP" | null = null;
    for (const module of manifest.modules ?? []) {
      if (module.type === "data" || module.type === "script") {
        type = "BP";
        break;
      }
      if (module.type === "resources") {
        type = "RP";
        break;
      }
    }
    if (!type) return null;
    return {
      uuid: header.uuid,
      name: header.name,
      description: typeof header.description === "string" ? header.description : "",
      version,
      type,
      dependencies: (manifest.dependencies ?? [])
        .map((dependency) => dependency.uuid)
        .filter((uuid): uuid is string => typeof uuid === "string" && uuid.length > 0),
    };
  } catch {
    return null;
  }
}

export interface InstalledPack {
  uuid: string;
  name: string;
  description: string;
  version: [number, number, number];
  type: "BP" | "RP";
  folder: string;
  dependencies: string[];
  enabled: boolean;
}

export interface AddonEntry {
  id: string;
  name: string;
  description: string;
  kind: "BP" | "RP" | "BP+RP";
  enabled: boolean;
  activeWorld: string;
  behaviorPack?: InstalledPack;
  resourcePack?: InstalledPack;
}

function normalizedPairKey(value: string): string {
  let normalized = value.toLowerCase().replaceAll(/\.[^.]+$/g, "");
  let previous = "";
  while (previous !== normalized) {
    previous = normalized;
    normalized = normalized.replaceAll(
      /(?:[-_ ]?(?:behavior|resource|bp|rp)(?:[-_ ]?pack)?)$/g,
      "",
    );
  }
  return normalized.replaceAll(/[^a-z0-9]+/g, "");
}

export function pairPacks(
  behaviorPacks: InstalledPack[],
  resourcePacks: InstalledPack[],
  activeWorld: string,
): AddonEntry[] {
  const entries: AddonEntry[] = [];
  const pairedBehavior = new Set<string>();
  const pairedResource = new Set<string>();

  function makeEntry(behaviorPack?: InstalledPack, resourcePack?: InstalledPack): AddonEntry {
    const packs = [behaviorPack, resourcePack].filter((pack): pack is InstalledPack =>
      Boolean(pack),
    );
    return {
      id: behaviorPack?.uuid ?? resourcePack?.uuid ?? randomUUID(),
      name: behaviorPack?.name ?? resourcePack?.name ?? "Unknown addon",
      description: behaviorPack?.description ?? resourcePack?.description ?? "",
      kind: behaviorPack && resourcePack ? "BP+RP" : behaviorPack ? "BP" : "RP",
      enabled: packs.every((pack) => pack.enabled),
      activeWorld,
      behaviorPack,
      resourcePack,
    };
  }

  for (const behaviorPack of behaviorPacks) {
    const resourcePack = resourcePacks.find(
      (candidate) =>
        !pairedResource.has(candidate.uuid) &&
        (behaviorPack.dependencies.includes(candidate.uuid) ||
          candidate.dependencies.includes(behaviorPack.uuid)),
    );
    if (!resourcePack) continue;
    pairedBehavior.add(behaviorPack.uuid);
    pairedResource.add(resourcePack.uuid);
    entries.push(makeEntry(behaviorPack, resourcePack));
  }

  for (const behaviorPack of behaviorPacks) {
    if (pairedBehavior.has(behaviorPack.uuid)) continue;
    const behaviorName = normalizedPairKey(behaviorPack.name);
    const behaviorFolder = normalizedPairKey(behaviorPack.folder);
    const resourcePack = resourcePacks.find((candidate) => {
      if (pairedResource.has(candidate.uuid)) return false;
      const resourceName = normalizedPairKey(candidate.name);
      const resourceFolder = normalizedPairKey(candidate.folder);
      return (
        (behaviorName && behaviorName === resourceName) ||
        (behaviorFolder && behaviorFolder === resourceFolder)
      );
    });
    if (!resourcePack) continue;
    pairedBehavior.add(behaviorPack.uuid);
    pairedResource.add(resourcePack.uuid);
    entries.push(makeEntry(behaviorPack, resourcePack));
  }

  for (const behaviorPack of behaviorPacks) {
    if (!pairedBehavior.has(behaviorPack.uuid)) entries.push(makeEntry(behaviorPack));
  }
  for (const resourcePack of resourcePacks) {
    if (!pairedResource.has(resourcePack.uuid)) entries.push(makeEntry(undefined, resourcePack));
  }
  return entries;
}

interface WorldPackEntry {
  pack_id: string;
  version: [number, number, number];
  [key: string]: unknown;
}

function packEntryUuid(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as { pack_id?: unknown; uuid?: unknown };
  if (typeof entry.pack_id === "string") return entry.pack_id;
  if (typeof entry.uuid === "string") return entry.uuid;
  return undefined;
}

function normalizeWorldPackEntries(value: unknown): WorldPackEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: WorldPackEntry[] = [];
  for (const item of value) {
    const uuid = packEntryUuid(item);
    if (!uuid || !item || typeof item !== "object") continue;
    const version = normalizeVersion((item as { version?: unknown }).version) ?? [1, 0, 0];
    entries.push({ ...(item as Record<string, unknown>), pack_id: uuid, version });
  }
  return entries;
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsoncFile(file: string): Promise<unknown> {
  try {
    const content = await readFile(file, "utf8");
    if (!content.trim()) return [];
    return parseJsonc(content);
  } catch {
    return [];
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temp, file);
}

async function walkFiles(root: string, maxDepth = 8): Promise<string[]> {
  const output: string[] = [];
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, depth + 1);
      else if (entry.isFile()) output.push(absolute);
    }
  }
  await walk(root, 0);
  return output;
}

async function findWorldRoot(staging: string): Promise<string | null> {
  const hasMarker = async (directory: string) =>
    (await exists(path.join(directory, "level.dat"))) ||
    (await exists(path.join(directory, "levelname.txt")));
  if (await hasMarker(staging)) return staging;
  const entries = await readdir(staging).catch(() => [] as string[]);
  if (entries.length !== 1) return null;
  const candidate = path.join(staging, entries[0]);
  return (await stat(candidate).catch(() => undefined))?.isDirectory() &&
    (await hasMarker(candidate))
    ? candidate
    : null;
}

function safeFolderName(value: string): string {
  const cleaned = value
    .trim()
    .replaceAll("/", "")
    .replaceAll("\\", "")
    .replaceAll(/[<>:"|?*\0]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return "world";
  return cleaned;
}

export class AddonService {
  private readonly lifecycle: ServerLifecycleService;
  private readonly config: AppConfig;
  private readonly hub: RealtimeHub;

  constructor(options: { lifecycle: ServerLifecycleService; config: AppConfig; hub: RealtimeHub }) {
    this.lifecycle = options.lifecycle;
    this.config = options.config;
    this.hub = options.hub;
  }

  private serverDir(serverId: string): string {
    return this.lifecycle.getServerDataDir(serverId);
  }

  private async activeWorld(serverId: string): Promise<string> {
    const serverDir = this.serverDir(serverId);
    const content = await readFile(path.join(serverDir, "server.properties"), "utf8").catch(
      () => "",
    );
    return parseServerProperties(content)["level-name"] || "Bedrock level";
  }

  private worldPackFile(serverDir: string, world: string, type: "BP" | "RP"): string {
    return path.join(
      serverDir,
      "worlds",
      world,
      type === "BP" ? "world_behavior_packs.json" : "world_resource_packs.json",
    );
  }

  private async readWorldPackEntries(file: string): Promise<WorldPackEntry[]> {
    return normalizeWorldPackEntries(await readJsoncFile(file));
  }

  private async scanPacks(
    serverDir: string,
    type: "BP" | "RP",
    enabledUuids: Set<string>,
  ): Promise<InstalledPack[]> {
    const root = path.join(serverDir, type === "BP" ? "behavior_packs" : "resource_packs");
    const packs: InstalledPack[] = [];
    for (const file of await walkFiles(root, 5)) {
      if (path.basename(file) !== "manifest.json") continue;
      const manifest = parsePackManifest(await readFile(file, "utf8").catch(() => ""));
      if (!manifest || manifest.type !== type) continue;
      const folder = path.relative(root, path.dirname(file)).split(path.sep).join("/");
      if (!folder || folder.startsWith("..")) continue;
      packs.push({ ...manifest, folder, enabled: enabledUuids.has(manifest.uuid) });
    }
    return packs.sort((a, b) => a.name.localeCompare(b.name));
  }

  private async loadAddons(serverId: string): Promise<{
    activeWorld: string;
    behaviorEntries: WorldPackEntry[];
    resourceEntries: WorldPackEntry[];
    behaviorPacks: InstalledPack[];
    resourcePacks: InstalledPack[];
    addons: AddonEntry[];
  }> {
    const serverDir = this.serverDir(serverId);
    const activeWorld = await this.activeWorld(serverId);
    const behaviorEntries = await this.readWorldPackEntries(
      this.worldPackFile(serverDir, activeWorld, "BP"),
    );
    const resourceEntries = await this.readWorldPackEntries(
      this.worldPackFile(serverDir, activeWorld, "RP"),
    );
    const behaviorPacks = await this.scanPacks(
      serverDir,
      "BP",
      new Set(behaviorEntries.map((entry) => entry.pack_id)),
    );
    const resourcePacks = await this.scanPacks(
      serverDir,
      "RP",
      new Set(resourceEntries.map((entry) => entry.pack_id)),
    );
    return {
      activeWorld,
      behaviorEntries,
      resourceEntries,
      behaviorPacks,
      resourcePacks,
      addons: pairPacks(behaviorPacks, resourcePacks, activeWorld),
    };
  }

  async listAddons(serverId: string): Promise<{ activeWorld: string; addons: AddonEntry[] }> {
    const state = await this.loadAddons(serverId);
    return { activeWorld: state.activeWorld, addons: state.addons };
  }

  private findAddon(addons: AddonEntry[], addonId: string): AddonEntry | undefined {
    return addons.find(
      (addon) =>
        addon.id === addonId ||
        addon.behaviorPack?.uuid === addonId ||
        addon.resourcePack?.uuid === addonId,
    );
  }

  private updateEntries(
    entries: WorldPackEntry[],
    pack: InstalledPack | undefined,
    enabled: boolean,
  ): WorldPackEntry[] {
    if (!pack) return entries;
    if (!enabled) return entries.filter((entry) => entry.pack_id !== pack.uuid);
    if (entries.some((entry) => entry.pack_id === pack.uuid)) return entries;
    return [...entries, { pack_id: pack.uuid, version: pack.version }];
  }

  async toggleAddon(serverId: string, addonId: string, enabled?: boolean): Promise<AddonEntry> {
    return this.lifecycle.withServerLock(serverId, async () => {
      const state = await this.loadAddons(serverId);
      const addon = this.findAddon(state.addons, addonId);
      if (!addon) throw new HttpError(404, "ADDON_NOT_FOUND", `Addon ${addonId} was not found`);
      const nextEnabled = enabled ?? !addon.enabled;
      const serverDir = this.serverDir(serverId);
      const worldDir = path.join(serverDir, "worlds", state.activeWorld);
      await mkdir(worldDir, { recursive: true });
      const behaviorFile = this.worldPackFile(serverDir, state.activeWorld, "BP");
      const resourceFile = this.worldPackFile(serverDir, state.activeWorld, "RP");
      const nextBehavior = this.updateEntries(
        state.behaviorEntries,
        addon.behaviorPack,
        nextEnabled,
      );
      const nextResource = this.updateEntries(
        state.resourceEntries,
        addon.resourcePack,
        nextEnabled,
      );
      const pendingWrites: Array<{ file: string; temp: string }> = [];
      if (addon.behaviorPack) {
        const temp = `${behaviorFile}.${randomUUID()}.tmp`;
        await writeFile(temp, `${JSON.stringify(nextBehavior, null, 2)}\n`, "utf8");
        pendingWrites.push({ file: behaviorFile, temp });
      }
      if (addon.resourcePack) {
        const temp = `${resourceFile}.${randomUUID()}.tmp`;
        await writeFile(temp, `${JSON.stringify(nextResource, null, 2)}\n`, "utf8");
        pendingWrites.push({ file: resourceFile, temp });
      }
      try {
        for (const pending of pendingWrites) await rename(pending.temp, pending.file);
      } catch (error) {
        await Promise.all(pendingWrites.map((pending) => rm(pending.temp, { force: true })));
        throw error;
      }
      this.hub.publish({ type: "server:updated", serverId });
      const refreshed = await this.loadAddons(serverId);
      const updated = this.findAddon(refreshed.addons, addonId);
      if (!updated) throw new HttpError(404, "ADDON_NOT_FOUND", `Addon ${addonId} was not found`);
      return updated;
    });
  }

  async deleteAddon(serverId: string, addonId: string): Promise<void> {
    return this.lifecycle.withServerLock(serverId, async () => {
      const state = await this.loadAddons(serverId);
      const addon = this.findAddon(state.addons, addonId);
      if (!addon) throw new HttpError(404, "ADDON_NOT_FOUND", `Addon ${addonId} was not found`);
      const uuids = new Set(
        [addon.behaviorPack?.uuid, addon.resourcePack?.uuid].filter((uuid): uuid is string =>
          Boolean(uuid),
        ),
      );
      const serverDir = this.serverDir(serverId);
      const worldsRoot = path.join(serverDir, "worlds");
      for (const world of await readdir(worldsRoot).catch(() => [] as string[])) {
        const worldPath = await resolveSafePath(worldsRoot, world, { allowRoot: false });
        if (!(await stat(worldPath).catch(() => undefined))?.isDirectory()) continue;
        for (const type of ["BP", "RP"] as const) {
          const file = this.worldPackFile(serverDir, world, type);
          if (!(await exists(file))) continue;
          const entries = await this.readWorldPackEntries(file);
          const filtered = entries.filter((entry) => !uuids.has(entry.pack_id));
          if (filtered.length !== entries.length) await writeJsonAtomic(file, filtered);
        }
      }
      for (const pack of [addon.behaviorPack, addon.resourcePack]) {
        if (!pack) continue;
        const root = path.join(serverDir, pack.type === "BP" ? "behavior_packs" : "resource_packs");
        const target = await resolveSafePath(root, pack.folder, { allowRoot: false });
        await rm(target, { recursive: true, force: true });
      }
      this.hub.publish({ type: "server:updated", serverId });
    });
  }

  private async uniqueWorldFolder(worldsRoot: string, desired: string): Promise<string> {
    const base = safeFolderName(desired);
    for (let index = 1; ; index += 1) {
      const candidate = index === 1 ? base : `${base}-${index}`;
      if (!(await exists(path.join(worldsRoot, candidate)))) return candidate;
    }
  }

  private async installWorld(serverId: string, worldRoot: string, filename: string) {
    const serverDir = this.serverDir(serverId);
    const worldsRoot = path.join(serverDir, "worlds");
    await mkdir(worldsRoot, { recursive: true });
    const levelName = await readFile(path.join(worldRoot, "levelname.txt"), "utf8")
      .then((value) => value.trim())
      .catch(() => "");
    const stem = path.basename(filename).replaceAll(/\.(mcworld|mctemplate|zip)$/gi, "");
    const worldName = levelName || safeFolderName(stem);
    const folder = await this.uniqueWorldFolder(worldsRoot, worldName);
    const target = await resolveSafePath(worldsRoot, folder, { allowRoot: false });
    await rename(worldRoot, target);
    this.hub.publish({ type: "server:updated", serverId });
    return { type: "world" as const, worldName: folder, installedPacks: [] };
  }

  private async extractNestedArchives(staging: string): Promise<void> {
    const extracted = new Set<string>();
    for (let depth = 1; depth <= 2; depth += 1) {
      const archives = (await walkFiles(staging, 8)).filter((file) => {
        const lower = file.toLowerCase();
        return (lower.endsWith(".mcpack") || lower.endsWith(".zip")) && !extracted.has(file);
      });
      if (archives.length === 0) break;
      for (const archive of archives) {
        extracted.add(archive);
        const destination = `${archive}.extracted`;
        await mkdir(destination, { recursive: true });
        await extractZipSafely({ zipPath: archive, destDir: destination });
      }
    }
  }

  private async uniquePackFolder(root: string, manifest: PackManifest): Promise<string> {
    const existing = await this.scanPacks(path.dirname(root), manifest.type, new Set()).catch(
      () => [] as InstalledPack[],
    );
    const match = existing.find((pack) => pack.uuid === manifest.uuid);
    if (match) return match.folder;
    const base = `${safeFolderName(manifest.name)}-${manifest.uuid.slice(0, 8)}`;
    for (let index = 1; ; index += 1) {
      const candidate = index === 1 ? base : `${base}-${index}`;
      if (!(await exists(path.join(root, candidate)))) return candidate;
    }
  }

  private async installPack(
    serverDir: string,
    manifest: PackManifest,
    sourceDirectory: string,
  ): Promise<{ uuid: string; name: string; type: "BP" | "RP"; folder: string }> {
    const root = path.join(serverDir, manifest.type === "BP" ? "behavior_packs" : "resource_packs");
    await mkdir(root, { recursive: true });
    const folder = await this.uniquePackFolder(root, manifest);
    const target = await resolveSafePath(root, folder, { allowRoot: false });
    await rm(target, { recursive: true, force: true });
    await mkdir(path.dirname(target), { recursive: true });
    await rename(sourceDirectory, target);
    return { uuid: manifest.uuid, name: manifest.name, type: manifest.type, folder };
  }

  async installPackage(
    serverId: string,
    input: { tempPath: string; filename: string },
  ): Promise<{
    type: "addon" | "world";
    installedPacks: Array<{ uuid: string; name: string; type: "BP" | "RP"; folder: string }>;
    worldName?: string;
  }> {
    return this.lifecycle.withServerLock(serverId, async () => {
      const extension = path.extname(input.filename).toLowerCase();
      if (![".mcaddon", ".mcpack", ".mcworld", ".mctemplate", ".zip"].includes(extension)) {
        throw new HttpError(400, "UNSUPPORTED_PACKAGE", "Unsupported package extension");
      }
      const staging = path.join(this.config.dataDir, ".tmp", `addon-${randomUUID()}`);
      try {
        try {
          await extractZipSafely({ zipPath: input.tempPath, destDir: staging });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, "INVALID_ADDON_PACKAGE", "Package archive could not be read");
        }
        if (extension === ".mcworld" || extension === ".mctemplate") {
          const worldRoot = await findWorldRoot(staging);
          if (!worldRoot) {
            throw new HttpError(
              400,
              "INVALID_WORLD_PACKAGE",
              "Archive does not contain a Bedrock world",
            );
          }
          return await this.installWorld(serverId, worldRoot, input.filename);
        }

        await this.extractNestedArchives(staging);
        const manifestFiles = (await walkFiles(staging, 8)).filter(
          (file) => path.basename(file) === "manifest.json",
        );
        const packs: Array<{ manifest: PackManifest; directory: string }> = [];
        const seenDirectories = new Set<string>();
        for (const manifestFile of manifestFiles) {
          const directory = path.dirname(manifestFile);
          if (seenDirectories.has(directory)) continue;
          seenDirectories.add(directory);
          const manifest = parsePackManifest(await readFile(manifestFile, "utf8").catch(() => ""));
          if (manifest) packs.push({ manifest, directory });
        }
        if (packs.length === 0) {
          const worldRoot = await findWorldRoot(staging);
          if (worldRoot) return await this.installWorld(serverId, worldRoot, input.filename);
          throw new HttpError(
            400,
            "INVALID_ADDON_PACKAGE",
            "Archive does not contain a valid addon or world",
          );
        }
        const serverDir = this.serverDir(serverId);
        const installedPacks = [];
        for (const pack of packs) {
          installedPacks.push(await this.installPack(serverDir, pack.manifest, pack.directory));
        }
        this.hub.publish({ type: "server:updated", serverId });
        return { type: "addon" as const, installedPacks };
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    });
  }
}
