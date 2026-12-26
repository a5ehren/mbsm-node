import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type AppConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";
import { DockerClient } from "../../src/server/docker/client.ts";
import { ServerLifecycleService } from "../../src/server/docker/lifecycle.ts";
import { RealtimeHub } from "../../src/server/realtime/hub.ts";
import { MockDockerServer } from "./mock_docker.ts";

export interface ServiceHarness {
  mock: MockDockerServer;
  db: ReturnType<typeof openDatabase>;
  config: AppConfig;
  lifecycle: ServerLifecycleService;
  docker: DockerClient;
  hub: RealtimeHub;
  dataDir: string;
  cleanup: () => Promise<void>;
}

export async function createServiceHarness(): Promise<ServiceHarness> {
  const mock = await MockDockerServer.start();
  const dataDir = mkdtempSync(path.join(tmpdir(), "mbsm-service-test-"));
  const config = loadConfig({
    DATA_DIR: dataDir,
    LOGIN_PASSWORD: "service-password",
    SESSION_SECRET: "service-session",
    DOCKER_HOST: `unix://${mock.socketPath}`,
    NODE_ENV: "test",
  });
  const db = openDatabase(":memory:");
  const docker = new DockerClient({ kind: "unix", socketPath: mock.socketPath });
  const hub = new RealtimeHub();
  const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
  await lifecycle.init();
  return {
    mock,
    db,
    config,
    lifecycle,
    docker,
    hub,
    dataDir,
    cleanup: async () => {
      db.close();
      await mock.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
