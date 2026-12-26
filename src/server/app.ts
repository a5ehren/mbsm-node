import { Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { createAuthMiddleware, createCsrfMiddleware } from "./auth/middleware.ts";
import type { AuthService } from "./auth/service.ts";
import type { AppConfig } from "./config.ts";
import { createAuthRoutes } from "./routes/auth.ts";

export interface AppDeps {
  config: AppConfig;
  db: DatabaseSync;
  auth: AuthService;
}

export function createApp(deps: AppDeps) {
  const app = new Hono();
  app.use("/api/*", createCsrfMiddleware());
  app.use("/api/*", createAuthMiddleware(deps.auth, deps.config));
  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: "Internal server error", code: "INTERNAL_ERROR" }, 500);
  });
  app.notFound((c) => {
    return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
  });
  return app.route("/api", createAuthRoutes(deps));
}

export type AppType = ReturnType<typeof createApp>;
