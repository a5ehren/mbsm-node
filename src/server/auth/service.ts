import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "../config.ts";

export const SESSION_COOKIE_NAME = "mbsm_session";
export const SESSION_TTL_SECONDS = 86400;

type AuthConfig = Pick<
  AppConfig,
  "loginPassword" | "sessionSecret" | "maxLoginAttempts" | "loginLockoutMinutes" | "nodeEnv"
>;

type LoginResult =
  | { ok: true; token: string; expiresAt: number }
  | {
      ok: false;
      reason: "invalid_credentials" | "locked";
      retryAfterSeconds?: number;
      remainingAttempts?: number;
    };

export class AuthService {
  private readonly db: DatabaseSync;
  private readonly config: AuthConfig;
  private readonly now: () => number;

  constructor(options: { db: DatabaseSync; config: AuthConfig; now?: () => number }) {
    this.db = options.db;
    this.config = options.config;
    this.now = options.now ?? Date.now;
  }

  verifyPassword(candidate: string): boolean {
    const expected = createHash("sha256").update(this.config.loginPassword).digest();
    const actual = createHash("sha256").update(candidate).digest();
    return timingSafeEqual(actual, expected);
  }

  getLockoutStatus(ip: string): {
    locked: boolean;
    retryAfterSeconds: number;
    attempts: number;
  } {
    const row = this.db
      .prepare("SELECT attempts, locked_until FROM login_attempts WHERE ip = ?")
      .get(ip);
    const lockedUntil = Number(row?.locked_until ?? 0);
    const remainingMs = lockedUntil - this.now();
    const locked = remainingMs > 0;
    return {
      locked,
      retryAfterSeconds: locked ? Math.ceil(remainingMs / 1000) : 0,
      attempts: Number(row?.attempts ?? 0),
    };
  }

  login(password: string, meta: { ip: string; userAgent?: string }): LoginResult {
    const now = this.now();
    const lockout = this.getLockoutStatus(meta.ip);
    if (lockout.locked) {
      return {
        ok: false,
        reason: "locked",
        retryAfterSeconds: lockout.retryAfterSeconds,
      };
    }

    if (!this.verifyPassword(password)) {
      const existing = this.db
        .prepare("SELECT attempts, locked_until FROM login_attempts WHERE ip = ?")
        .get(meta.ip);
      const priorLockExpired =
        Number(existing?.locked_until ?? 0) > 0 && Number(existing?.locked_until ?? 0) <= now;
      const attempts = (priorLockExpired ? 0 : Number(existing?.attempts ?? 0)) + 1;
      const lockedUntil =
        attempts >= this.config.maxLoginAttempts
          ? now + this.config.loginLockoutMinutes * 60_000
          : 0;
      this.db
        .prepare(
          `INSERT INTO login_attempts (ip, attempts, locked_until, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ip) DO UPDATE SET
           attempts = excluded.attempts,
           locked_until = excluded.locked_until,
           updated_at = excluded.updated_at`,
        )
        .run(meta.ip, attempts, lockedUntil, now);
      return {
        ok: false,
        reason: "invalid_credentials",
        remainingAttempts: Math.max(this.config.maxLoginAttempts - attempts, 0),
      };
    }

    this.db.prepare("DELETE FROM login_attempts WHERE ip = ?").run(meta.ip);
    const token = randomBytes(32).toString("base64url");
    const sessionId = this.hashToken(token);
    const expiresAt = now + SESSION_TTL_SECONDS * 1000;
    this.db
      .prepare(
        "INSERT INTO sessions (id, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sessionId, now, expiresAt, meta.ip, meta.userAgent ?? null);
    return { ok: true, token, expiresAt };
  }

  validateSession(
    token: string | undefined,
  ): { valid: true; sessionId: string; expiresAt: number } | { valid: false } {
    if (!token) return { valid: false };
    const sessionId = this.hashToken(token);
    const row = this.db.prepare("SELECT expires_at FROM sessions WHERE id = ?").get(sessionId);
    if (!row) return { valid: false };
    const expiresAt = Number(row.expires_at);
    if (expiresAt <= this.now()) {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
      return { valid: false };
    }
    return { valid: true, sessionId, expiresAt };
  }

  logout(token: string | undefined): void {
    if (!token) return;
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(this.hashToken(token));
  }

  pruneExpired(): void {
    const now = this.now();
    const staleBefore = now - this.config.loginLockoutMinutes * 60_000;
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.db
      .prepare(
        `DELETE FROM login_attempts
       WHERE (locked_until > 0 AND locked_until <= ?)
          OR (locked_until = 0 AND updated_at < ?)`,
      )
      .run(now, staleBefore);
  }

  private hashToken(token: string): string {
    return createHmac("sha256", this.config.sessionSecret).update(token).digest("hex");
  }
}
