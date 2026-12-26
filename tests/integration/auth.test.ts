import { describe, expect, it } from "vite-plus/test";
import { createApp } from "../../src/server/app.ts";
import { SESSION_COOKIE_NAME, AuthService } from "../../src/server/auth/service.ts";
import { loadConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";

function createTestApp(maxLoginAttempts = 3) {
  const config = loadConfig({
    DATA_DIR: "/tmp/mbsm-integration-data",
    LOGIN_PASSWORD: "integration-secret",
    SESSION_SECRET: "integration-session-secret",
    MAX_LOGIN_ATTEMPTS: String(maxLoginAttempts),
    NODE_ENV: "test",
  });
  const db = openDatabase(":memory:");
  const auth = new AuthService({ db, config });
  return { app: createApp({ config, db, auth }), db, auth, config };
}

function jsonRequest(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  return new Request(`http://example.com${path}`, { ...init, headers });
}

async function login(app: ReturnType<typeof createApp>, password: string) {
  return app.request(
    jsonRequest("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  );
}

function cookieHeader(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie?.split(";")[0] ?? "";
}

describe("authentication API", () => {
  it("serves health without authentication", async () => {
    const { app, db } = createTestApp();
    const response = await app.request("http://example.com/api/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", version: "0.1.0" });
    db.close();
  });

  it("reports unauthenticated status without leaking secrets", async () => {
    const { app, db } = createTestApp();
    const response = await app.request("http://example.com/api/auth/status");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ authenticated: false });
    expect(text).not.toContain("integration-secret");
    expect(text).not.toContain("integration-session-secret");
    db.close();
  });

  it("rejects protected API routes without or with a bogus cookie", async () => {
    const { app, db } = createTestApp();
    const missing = await app.request("http://example.com/api/servers");
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "Unauthorized", code: "UNAUTHORIZED" });

    const bogus = await app.request("http://example.com/api/servers", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=tampered` },
    });
    expect(bogus.status).toBe(401);
    db.close();
  });

  it("returns 401 for wrong passwords then 429 with Retry-After when locked", async () => {
    const { app, db } = createTestApp(3);
    for (const remainingAttempts of [2, 1, 0]) {
      const response = await login(app, "wrong");
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        code: "INVALID_CREDENTIALS",
        remainingAttempts,
      });
    }
    const locked = await login(app, "wrong");
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("900");
    expect(await locked.json()).toMatchObject({
      code: "LOCKED_OUT",
      retryAfterSeconds: 900,
    });
    db.close();
  });

  it("sets a hardened session cookie on login and authenticates subsequent requests", async () => {
    const { app, db } = createTestApp();
    const response = await login(app, "integration-secret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ authenticated: true });
    const setCookie = response.headers.get("set-cookie");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=86400");
    expect(setCookie).toContain("Path=/");

    const cookie = cookieHeader(setCookie);
    const status = await app.request("http://example.com/api/auth/status", {
      headers: { cookie },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ authenticated: true });
    db.close();
  });

  it("rejects cross-origin mutating requests", async () => {
    const { app, db } = createTestApp();
    const response = await app.request(
      jsonRequest("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password: "integration-secret" }),
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Invalid origin",
      code: "CSRF_REJECTED",
    });
    db.close();
  });

  it("logout deletes the SQLite session and prevents cookie reuse", async () => {
    const { app, db } = createTestApp();
    const loginResponse = await login(app, "integration-secret");
    const cookie = cookieHeader(loginResponse.headers.get("set-cookie"));

    const logout = await app.request(
      jsonRequest("/api/auth/logout", {
        method: "POST",
        body: "{}",
        headers: { cookie },
      }),
    );
    expect(logout.status).toBe(200);
    expect(await logout.json()).toEqual({ authenticated: false });
    expect(logout.headers.get("set-cookie")).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(logout.headers.get("set-cookie")).toMatch(/Expires=|Max-Age=0/);

    const sessionCount = db.prepare("SELECT COUNT(*) AS count FROM sessions").get();
    expect(Number(sessionCount?.count)).toBe(0);
    const status = await app.request("http://example.com/api/auth/status", {
      headers: { cookie },
    });
    expect(await status.json()).toEqual({ authenticated: false });
    const protectedResponse = await app.request("http://example.com/api/servers", {
      headers: { cookie },
    });
    expect(protectedResponse.status).toBe(401);
    db.close();
  });

  it("returns 404 for unknown API routes behind a valid session", async () => {
    const { app, db } = createTestApp();
    const loginResponse = await login(app, "integration-secret");
    const cookie = cookieHeader(loginResponse.headers.get("set-cookie"));
    const response = await app.request("http://example.com/api/unknown", {
      headers: { cookie },
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found", code: "NOT_FOUND" });
    db.close();
  });
});
