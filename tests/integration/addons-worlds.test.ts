import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import yazl from "yazl";
import { createAppRuntime } from "../../src/server/app.ts";
import { AuthService } from "../../src/server/auth/service.ts";
import { loadConfig, type AppConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";
import { DockerClient } from "../../src/server/docker/client.ts";
import { ServerLifecycleService } from "../../src/server/docker/lifecycle.ts";
import { RealtimeHub } from "../../src/server/realtime/hub.ts";
import { MockDockerServer } from "../helpers/mock_docker.ts";

interface Harness {
  app: ReturnType<typeof createAppRuntime>["app"];
  mock: MockDockerServer;
  lifecycle: ServerLifecycleService;
  db: ReturnType<typeof openDatabase>;
  config: AppConfig;
  cookie: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const mock = await MockDockerServer.start();
  const dataDir = mkdtempSync(path.join(tmpdir(), "mbsm-addons-test-"));
  const config = loadConfig({
    DATA_DIR: dataDir,
    LOGIN_PASSWORD: "addons-password",
    SESSION_SECRET: "addons-session",
    DOCKER_HOST: `unix://${mock.socketPath}`,
    NODE_ENV: "test",
  });
  const db = openDatabase(":memory:");
  const auth = new AuthService({ db, config });
  const docker = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
  const hub = new RealtimeHub();
  const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
  await lifecycle.init();
  const { app } = createAppRuntime({ config, db, auth, docker, lifecycle });
  const login = await app.request("http://example.com/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "addons-password" }),
  });
  return {
    app,
    mock,
    lifecycle,
    db,
    config,
    cookie: login.headers.get("set-cookie")?.split(";")[0] ?? "",
    dataDir,
    cleanup: async () => {
      db.close();
      await mock.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function api(harness: Harness, pathName: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cookie", harness.cookie);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return Promise.resolve(
    harness.app.request(`http://example.com${pathName}`, { ...init, headers }),
  );
}

async function createServer(harness: Harness) {
  const response = await api(harness, "/api/servers", {
    method: "POST",
    body: JSON.stringify({ name: "addons-server" }),
  });
  expect(response.status).toBe(201);
  return (await response.json()).server as { id: string; containerId: string };
}

async function zipBuffer(entries: Array<{ name: string; body: Buffer | string }>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const entry of entries) {
    zip.addBuffer(Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(entry.body), entry.name);
  }
  zip.end();
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    zip.outputStream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    zip.outputStream.once("end", resolve);
    zip.outputStream.once("error", reject);
  });
  return Buffer.concat(chunks);
}

function rawZipSlip(): Buffer {
  const name = Buffer.from("../../evil.txt", "utf8");
  const body = Buffer.from("evil");
  const crc = Number(zlib.crc32(body));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + body.length, 16);
  return Buffer.concat([local, name, body, central, name, end]);
}

function multipart(filename: string, body: Buffer): { body: Buffer; contentType: string } {
  const boundary = "----addons-test-boundary";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="package"; filename="${filename}"\r\ncontent-type: application/octet-stream\r\n\r\n`,
      ),
      body,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

function manifest(options: {
  uuid: string;
  name: string;
  type: "data" | "resources";
  dependencies?: string[];
}): string {
  return JSON.stringify({
    format_version: 2,
    header: {
      uuid: options.uuid,
      name: options.name,
      description: `${options.name} description`,
      version: [1, 0, 0],
    },
    modules: [{ type: options.type, uuid: `${options.uuid}-module`, version: [1, 0, 0] }],
    dependencies: (options.dependencies ?? []).map((uuid) => ({ uuid })),
  });
}

async function upload(harness: Harness, serverId: string, filename: string, body: Buffer) {
  const payload = multipart(filename, body);
  return api(harness, `/api/servers/${serverId}/addons/upload`, {
    method: "POST",
    headers: { "content-type": payload.contentType },
    body: new Uint8Array(payload.body),
  });
}

describe("addons and worlds integration", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await createHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  it("uploads folder-style and nested packs, unifies, toggles, and deletes BP+RP addons", async () => {
    const server = await createServer(harness);
    const bp1 = "11111111-1111-1111-1111-111111111111";
    const rp1 = "22222222-2222-2222-2222-222222222222";
    const folderAddon = await zipBuffer([
      {
        name: "CoolBP/manifest.json",
        body: manifest({ uuid: bp1, name: "Cool BP", type: "data", dependencies: [rp1] }),
      },
      { name: "CoolBP/pack.txt", body: "behavior" },
      {
        name: "CoolRP/manifest.json",
        body: manifest({ uuid: rp1, name: "Cool RP", type: "resources" }),
      },
      { name: "CoolRP/pack.txt", body: "resource" },
    ]);
    let response = await upload(harness, server.id, "cool.mcaddon", folderAddon);
    expect(response.status).toBe(201);
    expect((await response.json()).results[0].installedPacks).toHaveLength(2);

    const bp2 = "33333333-3333-3333-3333-333333333333";
    const rp2 = "44444444-4444-4444-4444-444444444444";
    const nestedBp = await zipBuffer([
      {
        name: "manifest.json",
        body: manifest({ uuid: bp2, name: "Nested BP", type: "data", dependencies: [rp2] }),
      },
    ]);
    const nestedRp = await zipBuffer([
      {
        name: "manifest.json",
        body: manifest({ uuid: rp2, name: "Nested RP", type: "resources" }),
      },
    ]);
    const nestedAddon = await zipBuffer([
      { name: "nested/behavior.mcpack", body: nestedBp },
      { name: "nested/resource.mcpack", body: nestedRp },
    ]);
    response = await upload(harness, server.id, "nested.mcaddon", nestedAddon);
    expect(response.status).toBe(201);
    expect((await response.json()).results[0].installedPacks).toHaveLength(2);

    const singleBp = "55555555-5555-5555-5555-555555555555";
    const singlePack = await zipBuffer([
      {
        name: "manifest.json",
        body: manifest({ uuid: singleBp, name: "Single BP", type: "data" }),
      },
    ]);
    response = await upload(harness, server.id, "single.mcpack", singlePack);
    expect(response.status).toBe(201);

    const listed = await api(harness, `/api/servers/${server.id}/addons`);
    expect(listed.status).toBe(200);
    const addonsBody = await listed.json();
    const unified = addonsBody.addons.find(
      (addon: { behaviorPack?: { uuid: string } }) => addon.behaviorPack?.uuid === bp1,
    );
    expect(unified).toMatchObject({ kind: "BP+RP", enabled: false });
    expect(
      addonsBody.addons.some(
        (addon: { id: string; kind: string }) => addon.id === bp2 && addon.kind === "BP+RP",
      ),
    ).toBe(true);

    const toggle = await api(harness, `/api/servers/${server.id}/addons/${unified.id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled: true }),
    });
    expect(toggle.status).toBe(200);
    expect((await toggle.json()).addon.enabled).toBe(true);
    const serverDir = harness.lifecycle.getServerDataDir(server.id);
    const worldDir = path.join(serverDir, "worlds", "Bedrock level");
    expect(
      JSON.parse(await readFile(path.join(worldDir, "world_behavior_packs.json"), "utf8")).map(
        (entry: { pack_id: string }) => entry.pack_id,
      ),
    ).toContain(bp1);
    expect(
      JSON.parse(await readFile(path.join(worldDir, "world_resource_packs.json"), "utf8")).map(
        (entry: { pack_id: string }) => entry.pack_id,
      ),
    ).toContain(rp1);

    const off = await api(harness, `/api/servers/${server.id}/addons/${unified.id}/toggle`, {
      method: "POST",
      body: "{}",
    });
    expect(off.status).toBe(200);
    expect((await off.json()).addon.enabled).toBe(false);

    const otherWorld = path.join(serverDir, "worlds", "Other World");
    await mkdir(otherWorld, { recursive: true });
    await writeFile(
      path.join(otherWorld, "world_behavior_packs.json"),
      JSON.stringify([{ pack_id: bp1, version: [1, 0, 0] }]),
    );
    await writeFile(
      path.join(otherWorld, "world_resource_packs.json"),
      JSON.stringify([{ pack_id: rp1, version: [1, 0, 0] }]),
    );
    const deleted = await api(harness, `/api/servers/${server.id}/addons/${unified.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect(
      JSON.parse(await readFile(path.join(otherWorld, "world_behavior_packs.json"), "utf8")),
    ).toHaveLength(0);
    expect(
      JSON.parse(await readFile(path.join(otherWorld, "world_resource_packs.json"), "utf8")),
    ).toHaveLength(0);
    const afterDelete = await (await api(harness, `/api/servers/${server.id}/addons`)).json();
    expect(afterDelete.addons.some((addon: { id: string }) => addon.id === unified.id)).toBe(false);
  });

  it("installs mcworld and mctemplate packages, switches active worlds, and deletes inactive worlds", async () => {
    const server = await createServer(harness);
    const worldPackage = await zipBuffer([
      { name: "Uploaded Folder/level.dat", body: "uploaded-level" },
      { name: "Uploaded Folder/levelname.txt", body: "Uploaded World\n" },
    ]);
    let response = await upload(harness, server.id, "uploaded.mcworld", worldPackage);
    expect(response.status).toBe(201);
    expect((await response.json()).results[0]).toMatchObject({
      type: "world",
      worldName: "Uploaded World",
    });

    const templatePackage = await zipBuffer([
      { name: "level.dat", body: "template-level" },
      { name: "levelname.txt", body: "Template World\n" },
    ]);
    response = await upload(harness, server.id, "template.mctemplate", templatePackage);
    expect(response.status).toBe(201);

    const worldsResponse = await api(harness, `/api/servers/${server.id}/worlds`);
    expect(worldsResponse.status).toBe(200);
    const worlds = (await worldsResponse.json()).worlds as Array<{
      folder: string;
      active: boolean;
    }>;
    expect(worlds.map((world) => world.folder)).toEqual(
      expect.arrayContaining(["Uploaded World", "Template World"]),
    );

    const enabled = await api(
      harness,
      `/api/servers/${server.id}/worlds/${encodeURIComponent("Uploaded World")}/enable`,
      {
        method: "POST",
        body: "{}",
      },
    );
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toMatchObject({ activeWorld: "Uploaded World", restarted: true });

    const deleted = await api(
      harness,
      `/api/servers/${server.id}/worlds/${encodeURIComponent("Template World")}`,
      {
        method: "DELETE",
      },
    );
    expect(deleted.status).toBe(200);
    const afterDelete = await (await api(harness, `/api/servers/${server.id}/worlds`)).json();
    expect(
      afterDelete.worlds.some((world: { folder: string }) => world.folder === "Template World"),
    ).toBe(false);
  });

  it("rejects zip-slip mcpack uploads and unsupported extensions with 400", async () => {
    const server = await createServer(harness);
    const zipSlip = await upload(harness, server.id, "evil.mcpack", rawZipSlip());
    expect(zipSlip.status).toBe(400);
    expect((await zipSlip.json()).code).toBe("INVALID_PATH");

    const unsupported = await upload(harness, server.id, "evil.txt", Buffer.from("not a package"));
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json()).code).toBe("UNSUPPORTED_PACKAGE");
  });
});
