import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson, apiUpload, formatBytes, formatDate, type AddonDto, type WorldDto } from "../api";
import { Badge } from "../components/Badge";
import { Button } from "../components/controls";

type Notify = (kind: "success" | "error", text: string) => void;

export function AddonsTab(props: { serverId: string; notify: Notify }) {
  const [addons, setAddons] = useState<AddonDto[]>([]);
  const [worlds, setWorlds] = useState<WorldDto[]>([]);
  const [activeWorld, setActiveWorld] = useState("");
  const [dragging, setDragging] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [addonBody, worldBody] = await Promise.all([
        apiJson<{ activeWorld: string; addons: AddonDto[] }>(
          `/api/servers/${props.serverId}/addons`,
        ),
        apiJson<{ activeWorld: string; worlds: WorldDto[] }>(
          `/api/servers/${props.serverId}/worlds`,
        ),
      ]);
      setAddons(addonBody.addons);
      setWorlds(worldBody.worlds);
      setActiveWorld(worldBody.activeWorld);
    } catch (error) {
      props.notify(
        "error",
        error instanceof Error ? error.message : "Unable to load addons and worlds",
      );
    }
  }, [props.serverId, props.notify]);
  useEffect(() => void refresh(), [refresh]);

  const upload = async (files: File[]) => {
    if (files.length === 0) return;
    try {
      await apiUpload(`/api/servers/${props.serverId}/addons/upload`, files);
      props.notify("success", `Installed ${files.length} package${files.length === 1 ? "" : "s"}`);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Package install failed");
    }
  };

  const toggle = async (addon: AddonDto) => {
    try {
      await apiJson(`/api/servers/${props.serverId}/addons/${addon.id}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled: !addon.enabled }),
      });
      props.notify("success", `${addon.name} ${addon.enabled ? "disabled" : "enabled"}`);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Toggle failed");
    }
  };

  const deleteAddon = async (addon: AddonDto) => {
    if (!confirm(`Delete ${addon.name}?`)) return;
    try {
      await apiJson(`/api/servers/${props.serverId}/addons/${addon.id}`, { method: "DELETE" });
      props.notify("success", "Addon deleted");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Delete failed");
    }
  };

  const switchWorld = async (world: WorldDto) => {
    try {
      const result = await apiJson<{ restarted: boolean }>(
        `/api/servers/${props.serverId}/worlds/${encodeURIComponent(world.folder)}/enable`,
        { method: "POST" },
      );
      props.notify(
        "success",
        `Active world switched${result.restarted ? " and server restarted" : ""}`,
      );
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "World switch failed");
    }
  };

  const deleteWorld = async (world: WorldDto) => {
    if (!confirm(`Delete world ${world.name}?`)) return;
    try {
      await apiJson(`/api/servers/${props.serverId}/worlds/${encodeURIComponent(world.folder)}`, {
        method: "DELETE",
      });
      props.notify("success", "World deleted");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "World delete failed");
    }
  };

  return (
    <div class="grid gap-4 xl:grid-cols-2">
      <section
        class={`rounded-xl border bg-zinc-900 p-4 ${dragging ? "border-emerald-500" : "border-zinc-800"}`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void upload([...(event.dataTransfer?.files ?? [])]);
        }}
      >
        <div class="mb-4 flex items-center justify-between">
          <div>
            <h2 class="font-medium text-zinc-100">Addons</h2>
            <p class="text-sm text-zinc-400">Active world: {activeWorld}</p>
          </div>
          <label class="cursor-pointer rounded bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500">
            Upload package
            <input
              type="file"
              multiple
              accept=".mcaddon,.mcpack,.mcworld,.mctemplate,.zip"
              class="hidden"
              onChange={(e) => void upload([...(e.currentTarget.files ?? [])])}
            />
          </label>
        </div>
        <p class="mb-3 rounded border border-dashed border-zinc-700 p-3 text-sm text-zinc-400">
          Drop .mcaddon, .mcpack, .mcworld, .mctemplate, or .zip files here.
        </p>
        <div class="flex flex-col gap-2">
          {addons.map((addon) => (
            <article key={addon.id} class="rounded border border-zinc-800 bg-zinc-950 p-3">
              <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 class="font-medium text-zinc-100">{addon.name}</h3>
                  <p class="text-xs text-zinc-500">{addon.description}</p>
                </div>
                <div class="flex gap-1">
                  <Badge>{addon.kind}</Badge>
                  <Badge>{addon.enabled ? "enabled" : "disabled"}</Badge>
                </div>
              </div>
              <div class="mb-3 text-xs text-zinc-500">
                {addon.behaviorPack ? `BP ${addon.behaviorPack.version.join(".")}` : ""}
                {addon.behaviorPack && addon.resourcePack ? " · " : ""}
                {addon.resourcePack ? `RP ${addon.resourcePack.version.join(".")}` : ""}
              </div>
              <div class="flex gap-2">
                <Button variant="primary" onClick={() => void toggle(addon)}>
                  {addon.enabled ? "Disable" : "Enable"}
                </Button>
                <Button variant="danger" onClick={() => void deleteAddon(addon)}>
                  Delete
                </Button>
              </div>
            </article>
          ))}
          {addons.length === 0 ? (
            <p class="p-4 text-center text-sm text-zinc-500">No addons installed.</p>
          ) : null}
        </div>
      </section>
      <section class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <h2 class="mb-4 font-medium text-zinc-100">Worlds</h2>
        <div class="flex flex-col gap-2">
          {worlds.map((world) => (
            <article key={world.folder} class="rounded border border-zinc-800 bg-zinc-950 p-3">
              <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 class="font-medium text-zinc-100">{world.name}</h3>
                  <p class="text-xs text-zinc-500">{world.folder}</p>
                </div>
                {world.active ? <Badge>active</Badge> : null}
              </div>
              <div class="mb-3 text-sm text-zinc-400">
                {formatBytes(world.sizeBytes)} · {formatDate(world.modifiedAt)} ·{" "}
                {world.hasLevelDat ? "level.dat present" : "not initialized"}
              </div>
              <div class="flex gap-2">
                {!world.active ? (
                  <Button variant="primary" onClick={() => void switchWorld(world)}>
                    Switch active world
                  </Button>
                ) : null}
                <Button variant="danger" onClick={() => void deleteWorld(world)}>
                  Delete
                </Button>
              </div>
            </article>
          ))}
          {worlds.length === 0 ? (
            <p class="p-4 text-center text-sm text-zinc-500">No worlds installed yet.</p>
          ) : null}
        </div>
      </section>
    </div>
  );
}
