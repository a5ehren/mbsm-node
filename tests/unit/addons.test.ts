import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  AddonService,
  pairPacks,
  parseJsonc,
  parsePackManifest,
  type InstalledPack,
} from "../../src/server/bedrock/addons.ts";
import { createServiceHarness, type ServiceHarness } from "../helpers/service_harness.ts";

function manifest(options: {
  uuid: string;
  name: string;
  type: "data" | "script" | "resources";
  version?: unknown;
  dependencies?: string[];
}): string {
  return JSON.stringify({
    format_version: 2,
    header: {
      uuid: options.uuid,
      name: options.name,
      description: `${options.name} description`,
      version: options.version ?? [1, 2, 3],
    },
    modules: [{ type: options.type, uuid: `${options.uuid}-module`, version: [1, 0, 0] }],
    dependencies: (options.dependencies ?? []).map((uuid) => ({ uuid })),
  });
}

function pack(
  uuid: string,
  type: "BP" | "RP",
  overrides: Partial<InstalledPack> = {},
): InstalledPack {
  return {
    uuid,
    name: overrides.name ?? `${type} Pack`,
    description: "",
    version: [1, 0, 0],
    type,
    folder: overrides.folder ?? uuid,
    dependencies: [],
    enabled: false,
    ...overrides,
  };
}

describe("JSONC parsing", () => {
  it("strips comments, trailing commas, BOM, and preserves string literals", () => {
    const parsed = parseJsonc<{ url: string; literal: string; nested: { value: number } }>(
      `\uFEFF{
        // line comment
        "url": "https://example.com/a//b",
        /* block comment */
        "literal": "/* keep */",
        "nested": { "value": 1, },
      }`,
    );
    expect(parsed).toEqual({
      url: "https://example.com/a//b",
      literal: "/* keep */",
      nested: { value: 1 },
    });
  });
});

describe("manifest parsing and pairing", () => {
  it("parses BP, RP, tuple versions, and semver strings", () => {
    expect(
      parsePackManifest(manifest({ uuid: "bp-1", name: "Behavior", type: "data" })),
    ).toMatchObject({ uuid: "bp-1", type: "BP", version: [1, 2, 3] });
    expect(
      parsePackManifest(manifest({ uuid: "bp-2", name: "Script", type: "script" })),
    ).toMatchObject({ type: "BP" });
    expect(
      parsePackManifest(
        manifest({ uuid: "rp-1", name: "Resource", type: "resources", version: "2.3.4" }),
      ),
    ).toMatchObject({ type: "RP", version: [2, 3, 4] });
    expect(parsePackManifest("{}")).toBeNull();
    expect(parsePackManifest("not json")).toBeNull();
  });

  it("pairs by dependency UUID, falls back to names, and leaves standalone packs unpaired", () => {
    const dependencyBp = pack("bp-dep", "BP", { dependencies: ["rp-dep"] });
    const dependencyRp = pack("rp-dep", "RP");
    const fallbackBp = pack("bp-name", "BP", { name: "Cool Pack BP", folder: "cool_bp" });
    const fallbackRp = pack("rp-name", "RP", { name: "Cool Pack RP", folder: "cool_rp" });
    const standaloneBp = pack("bp-alone", "BP");
    const standaloneRp = pack("rp-alone", "RP");
    const entries = pairPacks(
      [dependencyBp, fallbackBp, standaloneBp],
      [dependencyRp, fallbackRp, standaloneRp],
      "world",
    );
    expect(entries.filter((entry) => entry.kind === "BP+RP")).toHaveLength(2);
    expect(entries.find((entry) => entry.behaviorPack?.uuid === "bp-alone")?.kind).toBe("BP");
    expect(entries.find((entry) => entry.resourcePack?.uuid === "rp-alone")?.kind).toBe("RP");
  });
});

describe("AddonService atomic toggling", () => {
  let harness: ServiceHarness;
  beforeEach(async () => {
    harness = await createServiceHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  it("enables and disables BP+RP together without leaving temp files", async () => {
    const server = await harness.lifecycle.createServer({ name: "addons-unit", start: false });
    const serverDir = harness.lifecycle.getServerDataDir(server.id);
    const bpUuid = "11111111-1111-1111-1111-111111111111";
    const rpUuid = "22222222-2222-2222-2222-222222222222";
    await mkdir(path.join(serverDir, "behavior_packs", "cool_bp"), { recursive: true });
    await mkdir(path.join(serverDir, "resource_packs", "cool_rp"), { recursive: true });
    await writeFile(
      path.join(serverDir, "behavior_packs", "cool_bp", "manifest.json"),
      manifest({ uuid: bpUuid, name: "Cool BP", type: "data", dependencies: [rpUuid] }),
    );
    await writeFile(
      path.join(serverDir, "resource_packs", "cool_rp", "manifest.json"),
      manifest({ uuid: rpUuid, name: "Cool RP", type: "resources" }),
    );
    const service = new AddonService({
      lifecycle: harness.lifecycle,
      config: harness.config,
      hub: harness.hub,
    });
    const listed = await service.listAddons(server.id);
    expect(listed.addons[0]).toMatchObject({ kind: "BP+RP", enabled: false });

    const enabled = await service.toggleAddon(server.id, listed.addons[0].id, true);
    expect(enabled.enabled).toBe(true);
    const worldDir = path.join(serverDir, "worlds", "Bedrock level");
    const behaviorEntries = JSON.parse(
      await readFile(path.join(worldDir, "world_behavior_packs.json"), "utf8"),
    ) as Array<{ pack_id: string }>;
    const resourceEntries = JSON.parse(
      await readFile(path.join(worldDir, "world_resource_packs.json"), "utf8"),
    ) as Array<{ pack_id: string }>;
    expect(behaviorEntries.map((entry) => entry.pack_id)).toContain(bpUuid);
    expect(resourceEntries.map((entry) => entry.pack_id)).toContain(rpUuid);

    const disabled = await service.toggleAddon(server.id, listed.addons[0].id, false);
    expect(disabled.enabled).toBe(false);
    expect(
      JSON.parse(
        await readFile(path.join(worldDir, "world_behavior_packs.json"), "utf8"),
      ) as unknown[],
    ).toHaveLength(0);
    expect(
      JSON.parse(
        await readFile(path.join(worldDir, "world_resource_packs.json"), "utf8"),
      ) as unknown[],
    ).toHaveLength(0);
    expect((await readdir(worldDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
