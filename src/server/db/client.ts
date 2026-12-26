import { DatabaseSync } from "node:sqlite";
import { runMigrations } from "./migrations.ts";

export function openDatabase(dbPath: string, seeds: { publicIp?: string } = {}): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  runMigrations(db, seeds);
  return db;
}
