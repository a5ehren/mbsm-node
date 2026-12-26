import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson, type ServerDto } from "../api";
import { Button, Field, Select, TextArea, TextInput } from "../components/controls";

type Notify = (kind: "success" | "error", text: string) => void;

interface Healthcheck {
  mode: "auto" | "custom" | "disabled";
  test?: string[];
  interval: number;
  timeout: number;
  retries: number;
  startPeriod: number;
}

export function ConfigTab(props: {
  server: ServerDto;
  notify: Notify;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(props.server.name);
  const [version, setVersion] = useState(props.server.version);
  const [memory, setMemory] = useState(String(props.server.memoryMb));
  const [gamePort, setGamePort] = useState(String(props.server.gamePort));
  const [udpStart, setUdpStart] = useState(String(props.server.udpStart));
  const [transport, setTransport] = useState(props.server.transport);
  const [healthcheck, setHealthcheck] = useState<Healthcheck>({
    mode: "auto",
    interval: 30,
    timeout: 5,
    retries: 3,
    startPeriod: 60,
  });
  const [customTest, setCustomTest] = useState("");
  const [configContent, setConfigContent] = useState("");
  const [deleteData, setDeleteData] = useState(false);

  const load = useCallback(async () => {
    try {
      const [hc, config] = await Promise.all([
        apiJson<{ healthcheck: Healthcheck }>(`/api/servers/${props.server.id}/healthcheck`),
        apiJson<{ content: string }>(`/api/servers/${props.server.id}/config`),
      ]);
      setHealthcheck(hc.healthcheck);
      setCustomTest((hc.healthcheck.test ?? []).join("\n"));
      setConfigContent(config.content);
    } catch (error) {
      props.notify(
        "error",
        error instanceof Error ? error.message : "Unable to load configuration",
      );
    }
  }, [props.server.id, props.notify]);
  useEffect(() => void load(), [load]);

  const mutate = async (path: string, method: string, body: unknown, message: string) => {
    try {
      await apiJson(`/api/servers/${props.server.id}/${path}`, {
        method,
        body: JSON.stringify(body),
      });
      props.notify("success", message);
      props.onChanged();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Update failed");
    }
  };

  const saveHealthcheck = () => {
    void mutate(
      "healthcheck",
      "PUT",
      {
        ...healthcheck,
        interval: Number(healthcheck.interval),
        timeout: Number(healthcheck.timeout),
        retries: Number(healthcheck.retries),
        startPeriod: Number(healthcheck.startPeriod),
        test:
          healthcheck.mode === "custom"
            ? customTest
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean)
            : undefined,
      },
      "Healthcheck updated",
    );
  };

  const saveConfig = async () => {
    try {
      await apiJson(`/api/servers/${props.server.id}/config`, {
        method: "PUT",
        body: JSON.stringify({ content: configContent }),
      });
      props.notify("success", "server.properties saved");
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to save config");
    }
  };

  const deleteServer = async () => {
    if (
      !confirm(
        `Delete ${props.server.name}?${deleteData ? " Server data will also be deleted." : ""}`,
      )
    )
      return;
    try {
      await apiJson(`/api/servers/${props.server.id}?deleteData=${deleteData ? "true" : "false"}`, {
        method: "DELETE",
      });
      props.notify("success", "Server deleted");
      props.onDeleted();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Delete failed");
    }
  };

  return (
    <div class="grid gap-4 xl:grid-cols-2">
      <section class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <h2 class="mb-4 font-medium text-zinc-100">Lifecycle</h2>
        <div class="grid gap-3 md:grid-cols-2">
          <Field label="Name">
            <TextInput value={name} onInput={(e) => setName(e.currentTarget.value)} />
          </Field>
          <div class="flex items-end">
            <Button onClick={() => void mutate("rename", "POST", { name }, "Server renamed")}>
              Rename
            </Button>
          </div>
          <Field label="Version">
            <TextInput value={version} onInput={(e) => setVersion(e.currentTarget.value)} />
          </Field>
          <div class="flex items-end">
            <Button onClick={() => void mutate("version", "POST", { version }, "Version updated")}>
              Apply version
            </Button>
          </div>
          <Field label="Memory MiB">
            <TextInput
              type="number"
              value={memory}
              onInput={(e) => setMemory(e.currentTarget.value)}
            />
          </Field>
          <div class="flex items-end">
            <Button
              onClick={() =>
                void mutate("memory", "PUT", { memoryMb: Number(memory) }, "Memory updated")
              }
            >
              Apply memory
            </Button>
          </div>
          <Field label="Game port">
            <TextInput
              type="number"
              value={gamePort}
              onInput={(e) => setGamePort(e.currentTarget.value)}
            />
          </Field>
          <Field label="UDP start">
            <TextInput
              type="number"
              value={udpStart}
              onInput={(e) => setUdpStart(e.currentTarget.value)}
            />
          </Field>
          <div class="flex items-end md:col-span-2">
            <Button
              onClick={() =>
                void mutate(
                  "port",
                  "PUT",
                  { gamePort: Number(gamePort), udpStart: Number(udpStart) },
                  "Ports updated",
                )
              }
            >
              Apply ports
            </Button>
          </div>
          <Field label="Transport">
            <Select
              value={transport}
              onChange={(e) => setTransport(e.currentTarget.value as "nethernet" | "raknet")}
            >
              <option value="nethernet">NetherNet</option>
              <option value="raknet">RakNet</option>
            </Select>
          </Field>
          <div class="flex items-end">
            <Button
              onClick={() => void mutate("transport", "PUT", { transport }, "Transport updated")}
            >
              Apply transport
            </Button>
          </div>
        </div>
        <h3 class="mb-3 mt-6 font-medium text-zinc-100">Healthcheck</h3>
        <div class="grid gap-3 md:grid-cols-2">
          <Field label="Mode">
            <Select
              value={healthcheck.mode}
              onChange={(e) =>
                setHealthcheck({
                  ...healthcheck,
                  mode: e.currentTarget.value as Healthcheck["mode"],
                })
              }
            >
              <option value="auto">Auto</option>
              <option value="custom">Custom</option>
              <option value="disabled">Disabled</option>
            </Select>
          </Field>
          <Field label="Interval seconds">
            <TextInput
              type="number"
              value={String(healthcheck.interval)}
              onInput={(e) =>
                setHealthcheck({ ...healthcheck, interval: Number(e.currentTarget.value) })
              }
            />
          </Field>
          <Field label="Timeout seconds">
            <TextInput
              type="number"
              value={String(healthcheck.timeout)}
              onInput={(e) =>
                setHealthcheck({ ...healthcheck, timeout: Number(e.currentTarget.value) })
              }
            />
          </Field>
          <Field label="Retries">
            <TextInput
              type="number"
              value={String(healthcheck.retries)}
              onInput={(e) =>
                setHealthcheck({ ...healthcheck, retries: Number(e.currentTarget.value) })
              }
            />
          </Field>
          <Field label="Start period seconds">
            <TextInput
              type="number"
              value={String(healthcheck.startPeriod)}
              onInput={(e) =>
                setHealthcheck({ ...healthcheck, startPeriod: Number(e.currentTarget.value) })
              }
            />
          </Field>
        </div>
        {healthcheck.mode === "custom" ? (
          <Field label="Custom test lines">
            <TextArea
              rows={4}
              value={customTest}
              onInput={(e) => setCustomTest(e.currentTarget.value)}
            />
          </Field>
        ) : null}
        <div class="mt-3">
          <Button onClick={saveHealthcheck}>Save healthcheck</Button>
        </div>
        <h3 class="mb-3 mt-6 font-medium text-red-200">Danger zone</h3>
        <label class="mb-3 flex items-center gap-2 text-sm text-zinc-300">
          <input
            type="checkbox"
            checked={deleteData}
            onChange={(e) => setDeleteData(e.currentTarget.checked)}
          />{" "}
          Delete server data directory
        </label>
        <Button variant="danger" onClick={() => void deleteServer()}>
          Delete server
        </Button>
      </section>
      <section class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <div class="mb-3 flex items-center justify-between">
          <h2 class="font-medium text-zinc-100">server.properties</h2>
          <Button variant="primary" onClick={() => void saveConfig()}>
            Save
          </Button>
        </div>
        <TextArea
          class="h-[620px] w-full"
          spellcheck={false}
          value={configContent}
          onInput={(e) => setConfigContent(e.currentTarget.value)}
        />
      </section>
    </div>
  );
}
