import type { DatabaseSync } from "node:sqlite";
import type { RealtimeHub } from "../realtime/hub.ts";
import type { DockerClient, DockerEvent } from "./client.ts";
import { SERVER_ID_LABEL } from "./spec.ts";

export class DockerEventWatcher {
  private readonly docker: DockerClient;
  private readonly db: DatabaseSync;
  private readonly hub: RealtimeHub;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private abortController: AbortController | undefined;
  private running = false;
  private loopPromise: Promise<void> | undefined;

  constructor(options: {
    docker: DockerClient;
    db: DatabaseSync;
    hub: RealtimeHub;
    reconnectBaseMs?: number;
    reconnectMaxMs?: number;
  }) {
    this.docker = options.docker;
    this.db = options.db;
    this.hub = options.hub;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromise = this.loop();
  }

  stop(): void {
    this.running = false;
    this.abortController?.abort();
  }

  async waitStopped(): Promise<void> {
    await this.loopPromise;
  }

  private async loop(): Promise<void> {
    let delay = this.reconnectBaseMs;
    while (this.running && this.abortController) {
      try {
        await this.docker.streamEvents(
          {
            type: ["container"],
            event: ["start", "stop", "die", "health_status", "destroy"],
          },
          (event) => {
            delay = this.reconnectBaseMs;
            this.handleEvent(event);
          },
          this.abortController.signal,
        );
      } catch {
        if (!this.running) break;
      }
      if (!this.running) break;
      await this.wait(delay);
      delay = Math.min(delay * 2, this.reconnectMaxMs);
    }
  }

  private async wait(ms: number): Promise<void> {
    const signal = this.abortController?.signal;
    if (!signal || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timeout);
        resolve();
      };
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private handleEvent(event: DockerEvent): void {
    const containerId = event.Actor?.ID ?? event.id;
    if (!containerId) return;
    const serverId = event.Actor?.Attributes?.[SERVER_ID_LABEL] ?? this.lookupServerId(containerId);
    if (!serverId) return;
    const action = event.Action ?? event.status ?? "";
    if (action === "start") {
      this.hub.publish({ type: "server:status", serverId, status: "running", containerId });
    } else if (action === "stop" || action === "die") {
      this.hub.publish({ type: "server:status", serverId, status: "stopped", containerId });
    } else if (action === "destroy") {
      this.hub.publish({ type: "server:status", serverId, status: "destroyed", containerId });
    } else if (action.startsWith("health_status")) {
      const health = action.includes(":") ? action.split(":").at(-1)?.trim() : "unknown";
      this.hub.publish({
        type: "server:health",
        serverId,
        health: health ?? "unknown",
        containerId,
      });
    }
  }

  private lookupServerId(containerId: string): string | undefined {
    const rows = this.db.prepare("SELECT id, container_id FROM servers").all();
    for (const row of rows) {
      const candidate = String(row.container_id ?? "");
      if (
        candidate &&
        (candidate === containerId ||
          containerId.startsWith(candidate) ||
          candidate.startsWith(containerId))
      ) {
        return String(row.id);
      }
    }
    return undefined;
  }
}
