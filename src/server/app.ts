import { Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { createAuthMiddleware, createCsrfMiddleware } from "./auth/middleware.ts";
import type { AuthService } from "./auth/service.ts";
import type { AppConfig } from "./config.ts";
import { DockerApiError, DockerClient, parseDockerHost } from "./docker/client.ts";
import { ServerLifecycleService } from "./docker/lifecycle.ts";
import { HttpError } from "./errors.ts";
import { RealtimeHub } from "./realtime/hub.ts";
import { createAuthRoutes } from "./routes/auth.ts";
import { createServerRoutes } from "./routes/servers.ts";
import { createSettingsRoutes } from "./routes/settings.ts";
import { createStreamRoutes } from "./routes/stream.ts";

export interface AppDeps {
  config: AppConfig;
  db: DatabaseSync;
  auth: AuthService;
  docker?: DockerClient;
  hub?: RealtimeHub;
  lifecycle?: ServerLifecycleService;
}

export function createApp(deps: AppDeps) {
  const docker = deps.docker ?? new DockerClient(parseDockerHost(deps.config.dockerHost));
  const hub = deps.hub ?? deps.lifecycle?.hub ?? new RealtimeHub();
  const lifecycle =
    deps.lifecycle ?? new ServerLifecycleService({ db: deps.db, docker, config: deps.config, hub });
  const app = new Hono();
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
  return app
    .route("/api", createAuthRoutes(deps))
    .route("/api", createServerRoutes(lifecycle))
    .route("/api", createSettingsRoutes(lifecycle))
    .route("/api", createStreamRoutes(hub));
}

export type AppType = ReturnType<typeof createApp>;
