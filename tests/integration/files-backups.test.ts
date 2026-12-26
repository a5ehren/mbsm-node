import { serve } from "@hono/node-server";
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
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
  injectWebSocket: ReturnType<typeof createAppRuntime>["injectWebSocket"];
  mock: MockDockerServer;
  lifecycle: ServerLifecycleService;
  db: ReturnType<typeof openDatabase>;
  config: AppConfig;
  cookie: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}

async function createHarness(maxUploadMb = 1): Promise<Harness> {
  const mock = await MockDockerServer.start();
  const dataDir = mkdtempSync(path.join(tmpdir(), "mbsm-files-test-"));
  const config = loadConfig({
    DATA_DIR: dataDir,
    LOGIN_PASSWORD: "files-password",
    SESSION_SECRET: "files-session",
    DOCKER_HOST: `unix://${mock.socketPath}`,
    MAX_UPLOAD_MB: String(maxUploadMb),
    NODE_ENV: "test",
  });
  const db = openDatabase(":memory:");
  const auth = new AuthService({ db, config });
  const docker = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
  const hub = new RealtimeHub();
  const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
  await lifecycle.init();
  const { app, injectWebSocket } = createAppRuntime({ config, db, auth, docker, lifecycle });
  const login = await app.request("http://example.com/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "files-password" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  return {
    app,
    injectWebSocket,
    mock,
    lifecycle,
    db,
    config,
    cookie,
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

async function createServer(harness: Harness, name = "files-server") {
  const response = await api(harness, "/api/servers", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  expect(response.status).toBe(201);
  return (await response.json()).server as { id: string; containerId: string };
}

describe("file manager API", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await createHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  it("supports list, folder, content, download, rename, zip, unzip, delete, and traversal rejection", async () => {
    const server = await createServer(harness);
    const base = `/api/servers/${server.id}/files`;
    expect((await api(harness, base)).status).toBe(200);
    expect(
      (
        await api(harness, `${base}/folder`, {
          method: "POST",
          body: JSON.stringify({ path: "notes" }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(harness, `${base}/content`, {
          method: "PUT",
          body: JSON.stringify({ path: "notes/test.txt", content: "hello files" }),
        })
      ).status,
    ).toBe(200);
    const read = await api(harness, `${base}/content?path=${encodeURIComponent("notes/test.txt")}`);
    expect((await read.json()).content).toBe("hello files");
    const download = await api(
      harness,
      `${base}/download?path=${encodeURIComponent("notes/test.txt")}`,
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("hello files");
    expect(
      (
        await api(harness, `${base}/rename`, {
          method: "POST",
          body: JSON.stringify({ from: "notes/test.txt", to: "notes/renamed.txt" }),
        })
      ).status,
    ).toBe(200);
    const zip = await api(harness, `${base}/zip`, {
      method: "POST",
      body: JSON.stringify({ paths: ["notes"], destination: "notes.zip" }),
    });
    expect(zip.status).toBe(201);
    const unzip = await api(harness, `${base}/unzip`, {
      method: "POST",
      body: JSON.stringify({ path: "notes.zip", destination: "extracted" }),
    });
    expect(unzip.status).toBe(200);
    const extracted = await readFile(
      path.join(harness.dataDir, "servers", server.id, "extracted", "notes", "renamed.txt"),
      "utf8",
    );
    expect(extracted).toBe("hello files");
    const list = await api(harness, `${base}?path=${encodeURIComponent("extracted/notes")}`);
    expect((await list.json()).entries[0]).toMatchObject({ name: "renamed.txt", type: "file" });
    expect((await api(harness, `${base}?path=`, { method: "DELETE" })).status).toBe(400);
    expect(
      (await api(harness, `${base}/content?path=${encodeURIComponent("../server.properties")}`))
        .status,
    ).toBe(400);
    expect(
      (await api(harness, `${base}?path=${encodeURIComponent("notes")}`, { method: "DELETE" }))
        .status,
    ).toBe(200);
  });
});

describe("streaming uploads and backups", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await createHarness();
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  async function withHttpServer<T>(fn: (port: number) => Promise<T>): Promise<T> {
    const server = serve({ fetch: harness.app.fetch, hostname: "127.0.0.1", port: 0 });
    harness.injectWebSocket(server);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      return await fn(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  function multipartRequest(options: {
    port: number;
    serverId: string;
    fileSize: number;
    fileCount?: number;
  }): Promise<{ status: number; body: string }> {
    const boundary = "----mbsm-test-boundary";
    return new Promise((resolve) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: options.port,
          path: `/api/servers/${options.serverId}/files/upload?path=uploads`,
          method: "POST",
          headers: {
            cookie: harness.cookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", () => undefined);
      const count = options.fileCount ?? 1;
      for (let index = 0; index < count; index += 1) {
        req.write(
          `--${boundary}\r\ncontent-disposition: form-data; name="file${index}"; filename="f${index}.bin"\r\ncontent-type: application/octet-stream\r\n\r\n`,
        );
        const chunk = Buffer.alloc(64 * 1024, 65);
        let remaining = options.fileSize;
        while (remaining > 0) {
          const piece = chunk.subarray(0, Math.min(chunk.length, remaining));
          req.write(piece);
          remaining -= piece.length;
        }
        req.write("\r\n");
      }
      req.write(`--${boundary}--\r\n`);
      req.end();
    });
  }

  it("returns 404 for missing files and 400 when file endpoints target a directory", async () => {
    const server = await createServer(harness);
    const base = `/api/servers/${server.id}/files`;
    expect(
      (
        await api(harness, `${base}/folder`, {
          method: "POST",
          body: JSON.stringify({ path: "notes" }),
        })
      ).status,
    ).toBe(201);

    const missingContent = await api(
      harness,
      `${base}/content?path=${encodeURIComponent("missing.txt")}`,
    );
    expect(missingContent.status).toBe(404);
    expect((await missingContent.json()).code).toBe("FILE_NOT_FOUND");

    const missingDownload = await api(
      harness,
      `${base}/download?path=${encodeURIComponent("missing.txt")}`,
    );
    expect(missingDownload.status).toBe(404);
    expect((await missingDownload.json()).code).toBe("FILE_NOT_FOUND");

    const directoryContent = await api(
      harness,
      `${base}/content?path=${encodeURIComponent("notes")}`,
    );
    expect(directoryContent.status).toBe(400);
    expect((await directoryContent.json()).code).toBe("NOT_A_FILE");
  });

  it("supports multipart uploads through app.request fallback body conversion", async () => {
    const server = await createServer(harness);
    const boundary = "fallback-boundary";
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="fallback.txt"\r\ncontent-type: text/plain\r\n\r\n`,
      ),
      Buffer.from("fallback upload"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const response = await api(harness, `/api/servers/${server.id}/files/upload?path=uploads`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(response.status).toBe(201);
    expect(
      await readFile(
        path.join(harness.dataDir, "servers", server.id, "uploads", "fallback.txt"),
        "utf8",
      ),
    ).toBe("fallback upload");
  });

  it("streams multi-file uploads, rejects oversize cleanly, and keeps large uploads flat", async () => {
    const server = await createServer(harness);
    await withHttpServer(async (port) => {
      const multi = await multipartRequest({
        port,
        serverId: server.id,
        fileSize: 1024,
        fileCount: 2,
      });
      expect(multi.status).toBe(201);
      expect(JSON.parse(multi.body).files).toHaveLength(2);

      const tooLarge = await multipartRequest({
        port,
        serverId: server.id,
        fileSize: 1024 * 1024 + 1,
      });
      expect(tooLarge.status).toBe(413);
      expect(await readdir(path.join(harness.dataDir, ".tmp"))).toEqual([]);

      harness.config.maxUploadMb = 32;
      const heapBefore = process.memoryUsage().heapUsed;
      const large = await multipartRequest({
        port,
        serverId: server.id,
        fileSize: 20 * 1024 * 1024,
      });
      expect(large.status).toBe(201);
      const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
      expect(heapGrowth).toBeLessThan(15 * 1024 * 1024);
    });
  });

  it("creates, lists, restores, rejects invalid backups, and deletes backups", async () => {
    const server = await createServer(harness);
    const serverDir = path.join(harness.dataDir, "servers", server.id);
    const worldDir = path.join(serverDir, "worlds", "Bedrock level");
    await mkdir(worldDir, { recursive: true });
    await writeFile(path.join(worldDir, "level.dat"), "original-level");
    await writeFile(path.join(worldDir, "levelname.txt"), "Bedrock level");

    const created = await api(harness, `/api/servers/${server.id}/backups`, {
      method: "POST",
      body: "{}",
    });
    expect(created.status).toBe(201);
    const backup = (await created.json()).backup as { id: string };
    const listed = await api(harness, `/api/servers/${server.id}/backups`);
    expect((await listed.json()).backups[0]).toMatchObject({
      id: backup.id,
      worldName: "Bedrock level",
    });

    await writeFile(path.join(worldDir, "level.dat"), "modified-level");
    const countsBefore = harness.mock.getActionCounts(server.containerId);
    const restore = await api(harness, `/api/servers/${server.id}/backups/${backup.id}/restore`, {
      method: "POST",
      body: "{}",
    });
    expect(restore.status).toBe(200);
    expect(await readFile(path.join(worldDir, "level.dat"), "utf8")).toBe("original-level");
    const countsAfter = harness.mock.getActionCounts(server.containerId);
    expect(countsAfter.stop).toBe(countsBefore.stop + 1);
    expect(countsAfter.start).toBe(countsBefore.start + 1);
    expect(harness.mock.getContainer(server.containerId)?.running).toBe(true);

    const invalidName = "999-invalid.zip";
    await writeFile(path.join(harness.dataDir, "backups", server.id, invalidName), "not a zip");
    const invalid = await api(harness, `/api/servers/${server.id}/backups/${invalidName}/restore`, {
      method: "POST",
      body: "{}",
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).code).toBe("INVALID_WORLD_BACKUP");

    const deleted = await api(harness, `/api/servers/${server.id}/backups/${backup.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect(
      (await (await api(harness, `/api/servers/${server.id}/backups`)).json()).backups,
    ).toHaveLength(1);
  });
});
