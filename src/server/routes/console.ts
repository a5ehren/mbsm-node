import type { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import type { PlayerService } from "../bedrock/players.ts";
import type { DockerClient } from "../docker/client.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { HttpError } from "../errors.ts";

type UpgradeWebSocket = ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"];

function assertWebSocketOrigin(origin: string | undefined, host: string | undefined): void {
  if (!origin) return;
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {}
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
    throw new HttpError(403, "CSRF_REJECTED", "Invalid origin");
  }
}

export function createConsoleRoutes(options: {
  upgradeWebSocket: UpgradeWebSocket;
  docker: DockerClient;
  lifecycle: ServerLifecycleService;
  players: PlayerService;
}) {
  const { upgradeWebSocket, docker, lifecycle, players } = options;
  return new Hono().get(
    "/servers/:id/console",
    async (c, next) => {
      assertWebSocketOrigin(c.req.header("origin"), c.req.header("host"));
      const server = lifecycle.getServer(c.req.param("id"));
      if (!server.containerId) {
        throw new HttpError(409, "CONTAINER_MISSING", "Server has no container");
      }
      await next();
    },
    upgradeWebSocket((c) => {
      const serverId = c.req.param("id") ?? "";
      const server = lifecycle.getServer(serverId);
      const containerId = server.containerId ?? "";
      const abortController = new AbortController();
      const sendError = (ws: { send: (data: string) => void }, error: unknown) => {
        try {
          ws.send(
            JSON.stringify({
              type: "error",
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        } catch {}
      };
      return {
        onOpen: (_event, ws) => {
          void (async () => {
            try {
              const logs = await docker.streamContainerLogs(containerId, {
                tail: 100,
                signal: abortController.signal,
              });
              for await (const chunk of logs) {
                if (abortController.signal.aborted) break;
                ws.send(JSON.stringify({ type: "log", stream: chunk.stream, text: chunk.text }));
              }
            } catch (error) {
              if (!abortController.signal.aborted) sendError(ws, error);
            }
          })();
        },
        onMessage: (event, ws) => {
          void (async () => {
            try {
              if (typeof event.data !== "string") return;
              const message = JSON.parse(event.data) as { type?: string; command?: string };
              if (message.type !== "command" || typeof message.command !== "string") return;
              const result = await players.sendCommand(serverId, message.command);
              ws.send(
                JSON.stringify({
                  type: "commandResult",
                  command: message.command,
                  exitCode: result.exitCode,
                  stdout: result.stdout,
                  stderr: result.stderr,
                }),
              );
            } catch (error) {
              sendError(ws, error);
            }
          })();
        },
        onClose: () => {
          abortController.abort();
        },
        onError: () => {
          abortController.abort();
        },
      };
    }),
  );
}
