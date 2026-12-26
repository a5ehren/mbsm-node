import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { createAuthMiddleware, createCsrfMiddleware } from "./auth/middleware.ts";
import { AddonService } from "./bedrock/addons.ts";
import { PlayerService } from "./bedrock/players.ts";
import { WorldService } from "./bedrock/worlds.ts";
import { BackupService } from "./files/archive.ts";
import type { AuthService } from "./auth/service.ts";
import type { AppConfig } from "./config.ts";
import { DockerApiError, DockerClient, parseDockerHost } from "./docker/client.ts";
import { ServerLifecycleService } from "./docker/lifecycle.ts";
import { HttpError } from "./errors.ts";
import { RealtimeHub } from "./realtime/hub.ts";
import { createAddonRoutes } from "./routes/addons.ts";
import { createAuthRoutes } from "./routes/auth.ts";
import { createBackupRoutes } from "./routes/backups.ts";
import { createConsoleRoutes } from "./routes/console.ts";
import { createFileRoutes } from "./routes/files.ts";
import { createPlayerRoutes } from "./routes/players.ts";
import { createServerRoutes } from "./routes/servers.ts";
import { createSettingsRoutes } from "./routes/settings.ts";
import { createStreamRoutes } from "./routes/stream.ts";
import { createWorldRoutes } from "./routes/worlds.ts";

export interface AppDeps {
  config: AppConfig;
  db: DatabaseSync;
  auth: AuthService;
  docker?: DockerClient;
  hub?: RealtimeHub;
  lifecycle?: ServerLifecycleService;
  players?: PlayerService;
  backups?: BackupService;
  addons?: AddonService;
  worlds?: WorldService;
}

export function createAppRuntime(deps: AppDeps) {
  const docker = deps.docker ?? new DockerClient(parseDockerHost(deps.config.dockerHost));
  const hub = deps.hub ?? deps.lifecycle?.hub ?? new RealtimeHub();
  const lifecycle =
    deps.lifecycle ?? new ServerLifecycleService({ db: deps.db, docker, config: deps.config, hub });
  const players = deps.players ?? new PlayerService({ lifecycle, docker, hub });
  const backups = deps.backups ?? new BackupService({ lifecycle, docker, config: deps.config });
  const addons = deps.addons ?? new AddonService({ lifecycle, config: deps.config, hub });
  const worlds = deps.worlds ?? new WorldService({ lifecycle, docker, hub });
  const app = new Hono();
  const nodeWebSocket = createNodeWebSocket({ app });
  const upgradeWebSocket = nodeWebSocket.upgradeWebSocket;
  const injectWebSocket = (server: Parameters<typeof nodeWebSocket.injectWebSocket>[0]) =>
    nodeWebSocket.injectWebSocket(server);
  app.use("/api/*", createCsrfMiddleware());
  app.use("/api/*", createAuthMiddleware(deps.auth, deps.config));
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof DockerApiError) {
      const status = error.statusCode === 404 ? 404 : error.statusCode === 409 ? 409 : 502;
      return c.json({ error: error.message, code: "DOCKER_ERROR" }, status);
    }
    console.error(error);
    return c.json({ error: "Internal server error", code: "INTERNAL_ERROR" }, 500);
  });
  app.notFound((c) => {
    return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
  });
  const routes = app
    .route("/api", createAuthRoutes(deps))
    .route("/api", createServerRoutes(lifecycle))
    .route("/api", createSettingsRoutes(lifecycle))
    .route("/api", createStreamRoutes(hub))
    .route("/api", createPlayerRoutes(players))
    .route("/api", createFileRoutes(lifecycle, deps.config))
    .route("/api", createBackupRoutes(backups))
    .route("/api", createAddonRoutes(addons, deps.config))
    .route("/api", createWorldRoutes(worlds))
    .route("/api", createConsoleRoutes({ upgradeWebSocket, docker, lifecycle, players }));
  return { app: routes, injectWebSocket };
}

export function createApp(deps: AppDeps) {
  return createAppRuntime(deps).app;
}

export type AppType = ReturnType<typeof createApp>;
