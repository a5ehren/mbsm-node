import { serve } from "@hono/node-server";
import path from "node:path";
import { createApp } from "./app.ts";
import { AuthService } from "./auth/service.ts";
import { ensureDataDirs, loadConfig } from "./config.ts";
import { openDatabase } from "./db/client.ts";

const config = loadConfig();
ensureDataDirs(config.dataDir);
const db = openDatabase(path.join(config.dataDir, "manager.db"), {
  publicIp: config.publicIp,
});
const auth = new AuthService({ db, config });
const app = createApp({ config, db, auth });

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(`mbsm-node listening on ${info.address}:${info.port}`);
  },
);

const pruneInterval = setInterval(() => {
  auth.pruneExpired();
}, 60_000);
pruneInterval.unref();

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pruneInterval);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => {
    db.close();
    process.exit(1);
  }, 5_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
