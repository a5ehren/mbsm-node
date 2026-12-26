import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, type AuthService } from "../auth/service.ts";
import { getClientIp } from "../auth/middleware.ts";
import type { AppConfig } from "../config.ts";
import { zodErrorHook } from "../errors.ts";

const startedAt = Date.now();
const loginSchema = z.object({ password: z.string().min(1) });

export function createAuthRoutes(options: { auth: AuthService; config: AppConfig }) {
  const { auth, config } = options;
  return new Hono()
    .get("/health", (c) => {
      return c.json({
        status: "ok",
        version: "0.1.0",
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      });
    })
    .get("/auth/status", (c) => {
      const session = auth.validateSession(getCookie(c, SESSION_COOKIE_NAME));
      return c.json({ authenticated: session.valid });
    })
    .post("/auth/login", zValidator("json", loginSchema, zodErrorHook), (c) => {
      const { password } = c.req.valid("json");
      const result = auth.login(password, {
        ip: getClientIp(c, config.trustProxy),
        userAgent: c.req.header("user-agent"),
      });
      if (!result.ok) {
        if (result.reason === "locked") {
          const retryAfterSeconds = result.retryAfterSeconds ?? 0;
          c.header("Retry-After", String(retryAfterSeconds));
          return c.json(
            {
              error: "Too many failed login attempts",
              code: "LOCKED_OUT",
              retryAfterSeconds,
            },
            429,
          );
        }
        return c.json(
          {
            error: "Invalid credentials",
            code: "INVALID_CREDENTIALS",
            remainingAttempts: result.remainingAttempts ?? 0,
          },
          401,
        );
      }
      const forwardedSecure = config.trustProxy && c.req.header("x-forwarded-proto") === "https";
      setCookie(c, SESSION_COOKIE_NAME, result.token, {
        httpOnly: true,
        sameSite: "Lax",
        path: "/",
        maxAge: SESSION_TTL_SECONDS,
        secure: config.nodeEnv === "production" || forwardedSecure,
      });
      return c.json({ authenticated: true });
    })
    .post("/auth/logout", (c) => {
      auth.logout(getCookie(c, SESSION_COOKIE_NAME));
      deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
      return c.json({ authenticated: false });
    });
}
