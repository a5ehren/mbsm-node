import { serve } from "@hono/node-server";
import path from "node:path";
import { createAppRuntime } from "./app.ts";
import { DockerClient, parseDockerHost } from "./docker/client.ts";
import { DockerEventWatcher } from "./docker/events.ts";
import { ServerLifecycleService } from "./docker/lifecycle.ts";
import { RealtimeHub } from "./realtime/hub.ts";
import { AuthService } from "./auth/service.ts";
import { ensureDataDirs, loadConfig } from "./config.ts";
import { openDatabase } from "./db/client.ts";

const config = loadConfig();
ensureDataDirs(config.dataDir);
const db = openDatabase(path.join(config.dataDir, "manager.db"), {
  publicIp: config.publicIp,
});
const auth = new AuthService({ db, config });
const docker = new DockerClient(parseDockerHost(config.dockerHost));
const hub = new RealtimeHub();
const lifecycle = new ServerLifecycleService({ db, docker, config, hub });
await lifecycle.init();
const eventWatcher = new DockerEventWatcher({ docker, db, hub });
eventWatcher.start();
const { app, injectWebSocket } = createAppRuntime({ config, db, auth, docker, hub, lifecycle });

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

injectWebSocket(server);

const pruneInterval = setInterval(() => {
  auth.pruneExpired();
}, 60_000);
pruneInterval.unref();

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pruneInterval);
  eventWatcher.stop();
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
