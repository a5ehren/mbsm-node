import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppConfig } from "../config.ts";
import { SESSION_COOKIE_NAME, type AuthService } from "./service.ts";

const PUBLIC_API_PATHS = new Set(["/api/health", "/api/auth/status", "/api/auth/login"]);

export function getClientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwardedFor = c.req.header("x-forwarded-for");
    const firstForwardedIp = forwardedFor?.split(",")[0]?.trim();
    if (firstForwardedIp) return firstForwardedIp;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "unknown";
}

export function createAuthMiddleware(auth: AuthService, _config: AppConfig): MiddlewareHandler {
  return async (c, next) => {
    if (PUBLIC_API_PATHS.has(c.req.path)) {
      await next();
      return;
    }
    const session = auth.validateSession(getCookie(c, SESSION_COOKIE_NAME));
    if (!session.valid) {
      return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
    }
    c.set("sessionId", session.sessionId);
    await next();
  };
}

function hostMatches(value: string, host: string): boolean {
  try {
    return new URL(value).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function createCsrfMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) {
      await next();
      return;
    }
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    const origin = c.req.header("origin");
    const referer = c.req.header("referer");
    const valid =
      !host || (origin ? hostMatches(origin, host) : !referer || hostMatches(referer, host));
    if (!valid) {
      return c.json({ error: "Invalid origin", code: "CSRF_REJECTED" }, 403);
    }
    await next();
  };
}
