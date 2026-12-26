import type { DatabaseSync } from "node:sqlite";

const migrationV1 = `
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  container_id TEXT,
  version TEXT NOT NULL DEFAULT 'LATEST',
  memory_mb INTEGER NOT NULL DEFAULT 2048,
  game_port INTEGER NOT NULL UNIQUE,
  udp_start INTEGER NOT NULL UNIQUE,
  transport TEXT NOT NULL DEFAULT 'nethernet' CHECK (transport IN ('nethernet', 'raknet')),
  healthcheck_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE login_attempts (
  ip TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

export function runMigrations(db: DatabaseSync, seeds: { publicIp?: string } = {}): void {
  const versionRow = db.prepare("PRAGMA user_version").get();
  const currentVersion = Number(versionRow?.user_version ?? 0);
  if (currentVersion >= 1) return;

  db.exec("BEGIN");
  try {
    db.exec(migrationV1);
    const seed = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
    seed.run("public_ip", seeds.publicIp ?? "");
    seed.run("udp_range_base", "20000");
    seed.run("wg_public_iface", "eth0");
    seed.run("wg_interface", "wg0");
    seed.run("wg_home_ip", "10.8.0.2");
    db.exec("PRAGMA user_version = 1");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
