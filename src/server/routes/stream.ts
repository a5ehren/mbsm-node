import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { RealtimeHub } from "../realtime/hub.ts";

export function createStreamRoutes(hub: RealtimeHub) {
  return new Hono().get("/events", (c) => {
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: "connected", data: JSON.stringify({ connected: true }) });
      await new Promise<void>((resolve) => {
        const unsubscribe = hub.subscribe((event) => {
          if (stream.aborted || stream.closed) return;
          void stream.writeSSE({ event: event.type, data: JSON.stringify(event) }).catch(() => {
            stream.abort();
          });
        });
        const keepalive = setInterval(() => {
          if (stream.aborted || stream.closed) return;
          void stream.write(": keepalive\n\n").catch(() => {
            stream.abort();
          });
        }, 25_000);
        keepalive.unref();
        stream.onAbort(() => {
          unsubscribe();
          clearInterval(keepalive);
          resolve();
        });
      });
    });
  });
}
