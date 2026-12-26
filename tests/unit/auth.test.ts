import { describe, expect, it } from "vite-plus/test";
import { AuthService } from "../../src/server/auth/service.ts";
import { loadConfig, type AppConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/client.ts";

function createHarness(
  options: {
    now?: number;
    maxLoginAttempts?: number;
    loginLockoutMinutes?: number;
  } = {},
) {
  let now = options.now ?? 1_700_000_000_000;
  const db = openDatabase(":memory:");
  const config: AppConfig = {
    port: 3001,
    host: "127.0.0.1",
    dataDir: "/tmp/mbsm-test",
    dockerHost: "/var/run/docker.sock",
    loginPassword: "correct-password",
    sessionSecret: "test-session-secret",
    maxLoginAttempts: options.maxLoginAttempts ?? 3,
    loginLockoutMinutes: options.loginLockoutMinutes ?? 15,
    publicIp: "",
    maxUploadMb: 500,
    trustProxy: false,
    nodeEnv: "test",
  };
  const auth = new AuthService({ db, config, now: () => now });
  return {
    auth,
    db,
    config,
    advance(ms: number) {
      now += ms;
    },
    close() {
      db.close();
    },
  };
}

describe("AuthService", () => {
  it("verifies the exact password and rejects mismatches", () => {
    const harness = createHarness();
    expect(harness.auth.verifyPassword("correct-password")).toBe(true);
    expect(harness.auth.verifyPassword("wrong-password")).toBe(false);
    expect(harness.auth.verifyPassword("correct-password-longer")).toBe(false);
    expect(harness.auth.verifyPassword("")).toBe(false);
    harness.close();
  });

  it("locks out after the configured failures and resets after the window", () => {
    const harness = createHarness({ maxLoginAttempts: 3, loginLockoutMinutes: 15 });
    const ip = "192.0.2.10";
    expect(harness.auth.login("wrong", { ip })).toMatchObject({
      ok: false,
      reason: "invalid_credentials",
      remainingAttempts: 2,
    });
    expect(harness.auth.login("wrong", { ip })).toMatchObject({
      ok: false,
      reason: "invalid_credentials",
      remainingAttempts: 1,
    });
    expect(harness.auth.login("wrong", { ip })).toMatchObject({
      ok: false,
      reason: "invalid_credentials",
      remainingAttempts: 0,
    });

    const locked = harness.auth.login("correct-password", { ip });
    expect(locked).toMatchObject({ ok: false, reason: "locked", retryAfterSeconds: 900 });
    expect(harness.auth.getLockoutStatus(ip)).toMatchObject({
      locked: true,
      retryAfterSeconds: 900,
      attempts: 3,
    });

    harness.advance(15 * 60_000);
    expect(harness.auth.getLockoutStatus(ip).locked).toBe(false);
    expect(harness.auth.login("wrong", { ip })).toMatchObject({
      ok: false,
      reason: "invalid_credentials",
      remainingAttempts: 2,
    });
    harness.close();
  });

  it("clears failed attempts for an IP after a successful login", () => {
    const harness = createHarness({ maxLoginAttempts: 3 });
    const ip = "192.0.2.11";
    harness.auth.login("wrong", { ip });
    harness.auth.login("wrong", { ip });
    expect(harness.auth.login("correct-password", { ip }).ok).toBe(true);
    expect(harness.auth.getLockoutStatus(ip).attempts).toBe(0);
    expect(harness.auth.login("wrong", { ip })).toMatchObject({
      remainingAttempts: 2,
    });
    harness.close();
  });

  it("creates, validates, expires, and deletes sessions", () => {
    const harness = createHarness();
    const result = harness.auth.login("correct-password", { ip: "192.0.2.12" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const valid = harness.auth.validateSession(result.token);
    expect(valid).toMatchObject({ valid: true, expiresAt: result.expiresAt });

    harness.auth.logout(result.token);
    expect(harness.auth.validateSession(result.token)).toEqual({ valid: false });

    const second = harness.auth.login("correct-password", { ip: "192.0.2.12" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    harness.advance(24 * 60 * 60_000 + 1);
    expect(harness.auth.validateSession(second.token)).toEqual({ valid: false });
    harness.close();
  });

  it("prunes expired sessions and stale login attempt rows", () => {
    const harness = createHarness();
    const result = harness.auth.login("correct-password", { ip: "192.0.2.13" });
    expect(result.ok).toBe(true);
    harness.auth.login("wrong", { ip: "192.0.2.14" });
    harness.advance(16 * 60_000);
    harness.auth.pruneExpired();
    const attemptCount = harness.db.prepare("SELECT COUNT(*) AS count FROM login_attempts").get();
    expect(Number(attemptCount?.count)).toBe(0);
    harness.advance(24 * 60 * 60_000);
    harness.auth.pruneExpired();
    const sessionCount = harness.db.prepare("SELECT COUNT(*) AS count FROM sessions").get();
    expect(Number(sessionCount?.count)).toBe(0);
    harness.close();
  });
});

describe("loadConfig", () => {
  it("fails closed when LOGIN_PASSWORD is missing or blank", () => {
    expect(() => loadConfig({ DATA_DIR: "/tmp/data" })).toThrow();
    expect(() => loadConfig({ DATA_DIR: "/tmp/data", LOGIN_PASSWORD: "" })).toThrow();
    expect(() => loadConfig({ DATA_DIR: "/tmp/data", LOGIN_PASSWORD: "   " })).toThrow();
  });

  it("fails closed when DATA_DIR is missing or blank", () => {
    expect(() => loadConfig({ LOGIN_PASSWORD: "secret" })).toThrow();
    expect(() => loadConfig({ LOGIN_PASSWORD: "secret", DATA_DIR: "" })).toThrow();
  });

  it("falls back to the platform Docker host when DOCKER_HOST is empty", () => {
    const config = loadConfig({
      DATA_DIR: "/tmp/data",
      LOGIN_PASSWORD: "secret",
      DOCKER_HOST: "",
    });
    expect(config.dockerHost).toBe(
      process.platform === "win32" ? "tcp://localhost:2375" : "/var/run/docker.sock",
    );
  });
});
