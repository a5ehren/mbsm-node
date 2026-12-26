import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson, useEvents, type ServerDto } from "../api";
import { Badge } from "../components/Badge";
import { Button } from "../components/controls";
import { AddonsTab } from "./AddonsTab";
import { BackupsTab } from "./BackupsTab";
import { ConfigTab } from "./ConfigTab";
import { ConsoleTab } from "./ConsoleTab";
import { FilesTab } from "./FilesTab";

type Notify = (kind: "success" | "error", text: string) => void;
type Tab = "console" | "config" | "files" | "addons" | "backups";

const tabs: Array<[Tab, string]> = [
  ["console", "Console"],
  ["config", "Configuration"],
  ["files", "Files"],
  ["addons", "Addons & Worlds"],
  ["backups", "Backups"],
];

export function ServerDetail(props: {
  serverId: string;
  navigate: (path: string) => void;
  notify: Notify;
}) {
  const [server, setServer] = useState<ServerDto | null>(null);
  const [tab, setTab] = useState<Tab>("console");
  const refresh = useCallback(async () => {
    try {
      const body = await apiJson<{ server: ServerDto }>(`/api/servers/${props.serverId}`);
      setServer(body.server);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to load server");
    }
  }, [props.serverId, props.notify]);
  useEffect(() => void refresh(), [refresh]);
  useEvents(true, (event) => {
    if (!event.serverId || event.serverId === props.serverId) void refresh();
  });

  if (!server) return <main class="p-6 text-zinc-400">Loading server…</main>;

  const action = async (actionName: "start" | "stop" | "restart") => {
    try {
      await apiJson(`/api/servers/${server.id}/${actionName}`, { method: "POST", body: "{}" });
      props.notify("success", `${actionName} requested`);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Action failed");
    }
  };

  return (
    <main class="mx-auto max-w-7xl p-4">
      <header class="mb-4 rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <button
              type="button"
              class="mb-1 text-sm text-emerald-400 hover:underline"
              onClick={() => props.navigate("/")}
            >
              ← Dashboard
            </button>
            <h1 class="text-2xl font-semibold text-zinc-100">{server.name}</h1>
            <p class="text-sm text-zinc-400">
              {server.version} · {server.memoryMb} MiB · port {server.gamePort} · UDP{" "}
              {server.udpStart}–{server.udpStart + 15}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <Badge>{server.status ?? "unknown"}</Badge>
            <Badge>{server.health ?? "none"}</Badge>
            <Badge>{server.transport}</Badge>
            <Button onClick={() => void action("start")}>Start</Button>
            <Button onClick={() => void action("stop")}>Stop</Button>
            <Button onClick={() => void action("restart")}>Restart</Button>
          </div>
        </div>
      </header>
      <div class="mb-4 flex flex-wrap gap-2">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            class={`rounded px-3 py-2 text-sm ${tab === id ? "bg-emerald-600 text-white" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "console" ? <ConsoleTab serverId={server.id} notify={props.notify} /> : null}
      {tab === "config" ? (
        <ConfigTab
          server={server}
          notify={props.notify}
          onChanged={() => void refresh()}
          onDeleted={() => props.navigate("/")}
        />
      ) : null}
      {tab === "files" ? <FilesTab serverId={server.id} notify={props.notify} /> : null}
      {tab === "addons" ? <AddonsTab serverId={server.id} notify={props.notify} /> : null}
      {tab === "backups" ? <BackupsTab serverId={server.id} notify={props.notify} /> : null}
    </main>
  );
}
