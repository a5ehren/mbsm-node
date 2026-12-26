import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  dockerHost: string;
  hostDataDir?: string;
  loginPassword: string;
  sessionSecret: string;
  maxLoginAttempts: number;
  loginLockoutMinutes: number;
  publicIp: string;
  maxUploadMb: number;
  trustProxy: boolean;
  nodeEnv: "development" | "production" | "test";
}

const optionalNonEmptyString = z.preprocess(
  (value) => (value === "" || value === undefined ? undefined : value),
  z.string().min(1).optional(),
);

const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z.string().min(1).default("0.0.0.0"),
  DATA_DIR: z.string().min(1),
  DOCKER_HOST: optionalNonEmptyString,
  HOST_DATA_DIR: optionalNonEmptyString,
  LOGIN_PASSWORD: z
    .string()
    .refine((value) => value.trim().length > 0, "LOGIN_PASSWORD must not be blank"),
  SESSION_SECRET: optionalNonEmptyString,
  MAX_LOGIN_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_LOCKOUT_MINUTES: z.coerce.number().int().positive().default(15),
  PUBLIC_IP: z.string().default(""),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().default(500),
  TRUST_PROXY: z
    .preprocess((value) => value === true || value === "true" || value === "1", z.boolean())
    .default(false),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.parse(env);
  return {
    port: parsed.PORT,
    host: parsed.HOST,
    dataDir: path.resolve(parsed.DATA_DIR),
    dockerHost:
      parsed.DOCKER_HOST ??
      (process.platform === "win32" ? "tcp://localhost:2375" : "/var/run/docker.sock"),
    hostDataDir: parsed.HOST_DATA_DIR,
    loginPassword: parsed.LOGIN_PASSWORD,
    sessionSecret: parsed.SESSION_SECRET ?? randomBytes(32).toString("base64url"),
    maxLoginAttempts: parsed.MAX_LOGIN_ATTEMPTS,
    loginLockoutMinutes: parsed.LOGIN_LOCKOUT_MINUTES,
    publicIp: parsed.PUBLIC_IP,
    maxUploadMb: parsed.MAX_UPLOAD_MB,
    trustProxy: parsed.TRUST_PROXY,
    nodeEnv: parsed.NODE_ENV,
  };
}

export function ensureDataDirs(dataDir: string): void {
  const tmpDir = path.join(dataDir, ".tmp");
  for (const directory of [
    dataDir,
    path.join(dataDir, "servers"),
    path.join(dataDir, "backups"),
    tmpDir,
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  for (const entry of readdirSync(tmpDir)) {
    rmSync(path.join(tmpDir, entry), { recursive: true, force: true });
  }
}
