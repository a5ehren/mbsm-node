import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson, useEvents, type ServerDto } from "../api";
import { Badge } from "../components/Badge";
import { Button, Field, Select, TextInput } from "../components/controls";
import { Modal } from "../components/Modal";

interface UnmanagedContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  Status?: string;
}

function numberOrUndefined(value: string): number | undefined {
  return value.trim() ? Number(value) : undefined;
}

export function Dashboard(props: {
  navigate: (path: string) => void;
  notify: (kind: "success" | "error", text: string) => void;
}) {
  const [servers, setServers] = useState<ServerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [containers, setContainers] = useState<UnmanagedContainer[]>([]);
  const [form, setForm] = useState({
    name: "",
    version: "LATEST",
    memoryMb: "2048",
    gamePort: "",
    udpStart: "",
    transport: "nethernet",
    healthcheck: "auto",
  });

  const refresh = useCallback(async () => {
    try {
      const body = await apiJson<{ servers: ServerDto[] }>("/api/servers");
      setServers(body.servers);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to load servers");
    } finally {
      setLoading(false);
    }
  }, [props.notify]);
  useEffect(() => void refresh(), [refresh]);
  useEvents(true, () => void refresh());

  const action = async (server: ServerDto, actionName: "start" | "stop" | "restart") => {
    try {
      await apiJson(`/api/servers/${server.id}/${actionName}`, { method: "POST", body: "{}" });
      props.notify("success", `${server.name} ${actionName} requested`);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Action failed");
    }
  };

  const createServer = async () => {
    try {
      await apiJson("/api/servers", {
        method: "POST",
        body: JSON.stringify({
          name: form.name,
          version: form.version,
          memoryMb: Number(form.memoryMb),
          gamePort: numberOrUndefined(form.gamePort),
          udpStart: numberOrUndefined(form.udpStart),
          transport: form.transport,
          healthcheck: { mode: form.healthcheck },
        }),
      });
      props.notify("success", "Server created");
      setCreateOpen(false);
      setForm({ ...form, name: "" });
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Create failed");
    }
  };

  const openImport = async () => {
    setImportOpen(true);
    try {
      const body = await apiJson<{ containers: UnmanagedContainer[] }>("/api/servers/unmanaged");
      setContainers(body.containers);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to list containers");
    }
  };

  const importContainer = async (container: UnmanagedContainer) => {
    try {
      await apiJson("/api/servers/import", {
        method: "POST",
        body: JSON.stringify({ containerId: container.Id }),
      });
      props.notify("success", "Container imported");
      setImportOpen(false);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Import failed");
    }
  };

  return (
    <main class="mx-auto max-w-7xl p-4">
      <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="text-2xl font-semibold text-zinc-100">Servers</h1>
          <p class="text-sm text-zinc-400">Live Docker-backed Bedrock server fleet</p>
        </div>
        <div class="flex gap-2">
          <Button onClick={openImport}>Import container</Button>
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            Create server
          </Button>
        </div>
      </div>
      {loading ? <div class="text-zinc-400">Loading…</div> : null}
      {!loading && servers.length === 0 ? (
        <div class="rounded-xl border border-dashed border-zinc-700 p-10 text-center text-zinc-400">
          No servers yet. Create one or import an existing Bedrock container.
        </div>
      ) : null}
      <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {servers.map((server) => (
          <section key={server.id} class="rounded-xl border border-zinc-800 bg-zinc-900 p-4 shadow">
            <div class="mb-3 flex items-start justify-between gap-2">
              <div>
                <h2 class="text-lg font-semibold text-zinc-100">{server.name}</h2>
                <p class="text-xs text-zinc-500">
                  {server.version} · {server.memoryMb} MiB
                </p>
              </div>
              <div class="flex gap-1">
                <Badge>{server.status ?? "unknown"}</Badge>
                <Badge>{server.health ?? "none"}</Badge>
              </div>
            </div>
            <dl class="mb-4 grid grid-cols-2 gap-2 text-sm text-zinc-300">
              <div>
                <dt class="text-zinc-500">Game port</dt>
                <dd>{server.gamePort}</dd>
              </div>
              <div>
                <dt class="text-zinc-500">UDP block</dt>
                <dd>
                  {server.udpStart}–{server.udpStart + 15}
                </dd>
              </div>
              <div>
                <dt class="text-zinc-500">Transport</dt>
                <dd>
                  <Badge>{server.transport}</Badge>
                </dd>
              </div>
            </dl>
            <div class="flex flex-wrap gap-2">
              <Button onClick={() => void action(server, "start")}>Start</Button>
              <Button onClick={() => void action(server, "stop")}>Stop</Button>
              <Button onClick={() => void action(server, "restart")}>Restart</Button>
              <Button variant="primary" onClick={() => props.navigate(`/servers/${server.id}`)}>
                Manage
              </Button>
            </div>
          </section>
        ))}
      </div>

      <Modal title="Create server" open={createOpen} onClose={() => setCreateOpen(false)}>
        <div class="grid gap-3">
          <Field label="Name">
            <TextInput
              value={form.name}
              onInput={(e) => setForm({ ...form, name: e.currentTarget.value })}
            />
          </Field>
          <div class="grid grid-cols-2 gap-3">
            <Field label="Version">
              <TextInput
                value={form.version}
                onInput={(e) => setForm({ ...form, version: e.currentTarget.value })}
              />
            </Field>
            <Field label="Memory MiB">
              <TextInput
                type="number"
                value={form.memoryMb}
                onInput={(e) => setForm({ ...form, memoryMb: e.currentTarget.value })}
              />
            </Field>
            <Field label="Game port (optional)">
              <TextInput
                type="number"
                value={form.gamePort}
                onInput={(e) => setForm({ ...form, gamePort: e.currentTarget.value })}
              />
            </Field>
            <Field label="UDP start (optional)">
              <TextInput
                type="number"
                value={form.udpStart}
                onInput={(e) => setForm({ ...form, udpStart: e.currentTarget.value })}
              />
            </Field>
            <Field label="Transport">
              <Select
                value={form.transport}
                onChange={(e) => setForm({ ...form, transport: e.currentTarget.value })}
              >
                <option value="nethernet">NetherNet</option>
                <option value="raknet">RakNet</option>
              </Select>
            </Field>
            <Field label="Healthcheck">
              <Select
                value={form.healthcheck}
                onChange={(e) => setForm({ ...form, healthcheck: e.currentTarget.value })}
              >
                <option value="auto">Auto</option>
                <option value="disabled">Disabled</option>
              </Select>
            </Field>
          </div>
          <Button
            variant="primary"
            disabled={!form.name.trim()}
            onClick={() => void createServer()}
          >
            Create
          </Button>
        </div>
      </Modal>

      <Modal
        title="Import unmanaged container"
        open={importOpen}
        onClose={() => setImportOpen(false)}
        wide
      >
        {containers.length === 0 ? (
          <p class="text-zinc-400">No unmanaged itzg/minecraft-bedrock-server containers found.</p>
        ) : null}
        <div class="flex flex-col gap-2">
          {containers.map((container) => (
            <div
              key={container.Id}
              class="flex items-center justify-between rounded border border-zinc-800 bg-zinc-950 p-3"
            >
              <div>
                <div class="font-medium text-zinc-100">
                  {(container.Names?.[0] ?? container.Id).replace(/^\//, "")}
                </div>
                <div class="text-xs text-zinc-500">
                  {container.Image} · {container.Status}
                </div>
              </div>
              <Button variant="primary" onClick={() => void importContainer(container)}>
                Import
              </Button>
            </div>
          ))}
        </div>
      </Modal>
    </main>
  );
}
