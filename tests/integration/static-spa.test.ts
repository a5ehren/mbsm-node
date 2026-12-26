import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createAppRuntime } from "../../src/server/app.ts";
import { AuthService } from "../../src/server/auth/service.ts";
import { loadConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";
import { DockerClient } from "../../src/server/docker/client.ts";
import { ServerLifecycleService } from "../../src/server/docker/lifecycle.ts";
import { RealtimeHub } from "../../src/server/realtime/hub.ts";
import { MockDockerServer } from "../helpers/mock_docker.ts";

describe("static SPA serving", () => {
  let root: string;
  let dataDir: string;
  let webDir: string;
  let mock: MockDockerServer;
  let cleanup: () => Promise<void>;
  let app: ReturnType<typeof createAppRuntime>["app"];
  let cookie = "";

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "mbsm-static-test-"));
    dataDir = path.join(root, "data");
    webDir = path.join(root, "web");
    await mkdir(path.join(webDir, "assets"), { recursive: true });
    await writeFile(path.join(webDir, "index.html"), "<!doctype html><title>spa</title>");
    await writeFile(path.join(webDir, "assets", "app.js"), "console.log('spa')");
    mock = await MockDockerServer.start();
    const config = loadConfig({
      DATA_DIR: dataDir,
      LOGIN_PASSWORD: "static-password",
      SESSION_SECRET: "static-session",
      DOCKER_HOST: `unix://${mock.socketPath}`,
      NODE_ENV: "test",
    });
    const db = openDatabase(":memory:");
    const auth = new AuthService({ db, config });
    const docker = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
    const hub = new RealtimeHub();
    const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
    await lifecycle.init();
    app = createAppRuntime({ config, db, auth, docker, lifecycle, webDistDir: webDir }).app;
    const login = await app.request("http://example.com/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "static-password" }),
    });
    cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    cleanup = async () => {
      db.close();
      await mock.close();
      rmSync(root, { recursive: true, force: true });
    };
  });

  afterEach(async () => {
    await cleanup();
  });

  it("serves assets, SPA fallback, and cache headers", async () => {
    const index = await app.request("http://example.com/");
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(await index.text()).toContain("<title>spa</title>");

    const asset = await app.request("http://example.com/assets/app.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toContain("console.log");

    const fallback = await app.request("http://example.com/servers/test-server");
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toContain("<title>spa</title>");

    const missingAsset = await app.request("http://example.com/assets/missing.js");
    expect(missingAsset.status).toBe(404);
  });

  it("rejects traversal and keeps API JSON auth/404 behavior isolated", async () => {
    const traversal = await app.request("http://example.com/%2e%2e%2fsecret.txt");
    expect([400, 404]).toContain(traversal.status);

    const unauthenticated = await app.request("http://example.com/api/not-a-route");
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("content-type")).toContain("application/json");

    const missing = await app.request("http://example.com/api/not-a-route", {
      headers: { cookie },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "NOT_FOUND" });
  });
});
