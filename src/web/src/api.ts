import { hc } from "hono/client";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { AppType } from "../../server/app.ts";

export const rpc = hc<AppType>("/");

export interface ServerDto {
  id: string;
  name: string;
  containerId: string | null;
  version: string;
  memoryMb: number;
  gamePort: number;
  udpStart: number;
  transport: "nethernet" | "raknet";
  status?: string;
  health?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface PlayerDto {
  name: string;
  online: boolean;
  profile?: Record<string, unknown> | null;
}

export interface AddonDto {
  id: string;
  name: string;
  description: string;
  kind: "BP" | "RP" | "BP+RP";
  enabled: boolean;
  behaviorPack?: { uuid: string; name: string; version: [number, number, number] };
  resourcePack?: { uuid: string; name: string; version: [number, number, number] };
}

export interface WorldDto {
  name: string;
  folder: string;
  active: boolean;
  sizeBytes: number;
  modifiedAt: number;
  hasLevelDat: boolean;
}

export interface BackupDto {
  id: string;
  filename: string;
  worldName: string;
  size: number;
  createdAt: number;
}

export interface FileEntryDto {
  name: string;
  path: string;
  type: "file" | "directory" | "other";
  size: number;
  modifiedAt: number;
}

export interface ConsoleLine {
  stream: "stdout" | "stderr" | "command" | "error";
  text: string;
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | undefined;

export function setUnauthorizedHandler(handler: UnauthorizedHandler): void {
  unauthorizedHandler = handler;
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (response.status === 401) unauthorizedHandler?.();
  return response;
}

export async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(path, init);
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed with status ${response.status}`);
  return body as T;
}

export async function apiUpload<T>(path: string, files: File[]): Promise<T> {
  const body = new FormData();
  for (const file of files) body.append("files", file, file.name);
  const response = await apiFetch(path, { method: "POST", body });
  const json = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(json.error ?? `Upload failed with status ${response.status}`);
  return json as T;
}

export function useEvents(enabled: boolean, onEvent: (event: Record<string, unknown>) => void) {
  const callback = useRef(onEvent);
  callback.current = onEvent;
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const source = new EventSource("/api/events");
    const handle = (event: MessageEvent) => {
      try {
        callback.current(JSON.parse(event.data) as Record<string, unknown>);
      } catch {}
    };
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    for (const type of ["server:status", "server:health", "server:players", "server:updated"]) {
      source.addEventListener(type, handle);
    }
    source.addEventListener("connected", handle);
    return () => {
      setConnected(false);
      source.close();
    };
  }, [enabled]);
  return connected;
}

export function useConsoleSocket(serverId: string, enabled: boolean) {
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [mode, setMode] = useState<"connecting" | "websocket" | "polling">("connecting");
  const socketRef = useRef<WebSocket | null>(null);
  const append = useCallback((line: ConsoleLine) => {
    setLines((current) => [...current.slice(-499), line]);
  }, []);

  useEffect(() => {
    if (!enabled || !serverId) return;
    setLines([]);
    setMode("connecting");
    let closed = false;
    let poll: number | undefined;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}/api/servers/${serverId}/console`);
    socketRef.current = socket;
    socket.onopen = () => {
      if (!closed) setMode("websocket");
    };
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          type?: string;
          stream?: "stdout" | "stderr";
          text?: string;
          stdout?: string;
          stderr?: string;
          error?: string;
          command?: string;
        };
        if (message.type === "log" && message.text) {
          append({ stream: message.stream === "stderr" ? "stderr" : "stdout", text: message.text });
        } else if (message.type === "commandResult") {
          if (message.stdout) append({ stream: "stdout", text: message.stdout });
          if (message.stderr) append({ stream: "stderr", text: message.stderr });
        } else if (message.type === "error" && message.error) {
          append({ stream: "error", text: `${message.error}\n` });
        }
      } catch {}
    };
    const startPolling = () => {
      if (closed || poll !== undefined) return;
      setMode("polling");
      const load = async () => {
        try {
          const body = await apiJson<{
            logs: Array<{ stream: "stdout" | "stderr"; text: string }>;
          }>(`/api/servers/${serverId}/logs?tail=100`);
          if (!closed) setLines(body.logs.map((log) => ({ stream: log.stream, text: log.text })));
        } catch {}
      };
      void load();
      poll = window.setInterval(load, 5_000);
    };
    socket.onerror = startPolling;
    socket.onclose = startPolling;
    return () => {
      closed = true;
      socketRef.current = null;
      socket.close();
      if (poll !== undefined) window.clearInterval(poll);
    };
  }, [serverId, enabled, append]);

  const sendCommand = useCallback(
    (command: string) => {
      if (!command.trim()) return;
      append({ stream: "command", text: `> ${command}\n` });
      if (socketRef.current?.readyState === WebSocket.OPEN) {
        socketRef.current.send(JSON.stringify({ type: "command", command }));
      } else {
        void apiJson(`/api/servers/${serverId}/command`, {
          method: "POST",
          body: JSON.stringify({ command }),
        }).catch((error: unknown) => append({ stream: "error", text: `${String(error)}\n` }));
      }
    },
    [serverId, append],
  );

  return { lines, mode, sendCommand, clear: () => setLines([]) };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`;
}

export function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}
