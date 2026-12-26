import { describe, expect, it } from "vite-plus/test";
import { openDatabase } from "../../src/server/db/client.ts";

describe("database migrations", () => {
  it("creates the v1 schema and seeds default settings", () => {
    const db = openDatabase(":memory:", { publicIp: "203.0.113.8" });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    expect(tables).toEqual(["login_attempts", "servers", "sessions", "settings"]);
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(1);

    const settings = Object.fromEntries(
      db
        .prepare("SELECT key, value FROM settings")
        .all()
        .map((row) => [row.key, row.value]),
    );
    expect(settings).toEqual({
      public_ip: "203.0.113.8",
      udp_range_base: "20000",
      wg_public_iface: "eth0",
      wg_interface: "wg0",
      wg_home_ip: "10.8.0.2",
    });

    const serverColumns = db
      .prepare("PRAGMA table_info(servers)")
      .all()
      .map((row) => row.name);
    expect(serverColumns).toEqual([
      "id",
      "name",
      "container_id",
      "version",
      "memory_mb",
      "game_port",
      "udp_start",
      "transport",
      "healthcheck_json",
      "created_at",
      "updated_at",
    ]);
    db.close();
  });
});
