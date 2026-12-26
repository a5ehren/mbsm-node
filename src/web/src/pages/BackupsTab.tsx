import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson, formatBytes, formatDate, type BackupDto } from "../api";
import { Button, TextInput } from "../components/controls";

type Notify = (kind: "success" | "error", text: string) => void;

export function BackupsTab(props: { serverId: string; notify: Notify }) {
  const [backups, setBackups] = useState<BackupDto[]>([]);
  const [worldName, setWorldName] = useState("");
  const refresh = useCallback(async () => {
    try {
      const body = await apiJson<{ backups: BackupDto[] }>(
        `/api/servers/${props.serverId}/backups`,
      );
      setBackups(body.backups);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to load backups");
    }
  }, [props.serverId, props.notify]);
  useEffect(() => void refresh(), [refresh]);

  const create = async () => {
    try {
      await apiJson(`/api/servers/${props.serverId}/backups`, {
        method: "POST",
        body: JSON.stringify(worldName.trim() ? { worldName: worldName.trim() } : {}),
      });
      setWorldName("");
      props.notify("success", "Backup created");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Backup failed");
    }
  };

  const restore = async (backup: BackupDto) => {
    if (
      !confirm(
        `Restore ${backup.filename}? The current world will be replaced and a running server restarted.`,
      )
    )
      return;
    try {
      await apiJson(
        `/api/servers/${props.serverId}/backups/${encodeURIComponent(backup.id)}/restore`,
        { method: "POST", body: "{}" },
      );
      props.notify("success", "Backup restored");
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Restore failed");
    }
  };

  const remove = async (backup: BackupDto) => {
    if (!confirm(`Delete ${backup.filename}?`)) return;
    try {
      await apiJson(`/api/servers/${props.serverId}/backups/${encodeURIComponent(backup.id)}`, {
        method: "DELETE",
      });
      props.notify("success", "Backup deleted");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Delete failed");
    }
  };

  return (
    <section class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div class="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 class="font-medium text-zinc-100">World backups</h2>
          <p class="text-sm text-zinc-400">Streamed zip archives of the active world</p>
        </div>
        <div class="flex gap-2">
          <TextInput
            placeholder="Optional world name"
            value={worldName}
            onInput={(e) => setWorldName(e.currentTarget.value)}
          />
          <Button variant="primary" onClick={() => void create()}>
            Create backup
          </Button>
        </div>
      </div>
      <div class="overflow-x-auto rounded-lg border border-zinc-800">
        <table class="w-full text-left text-sm">
          <thead class="bg-zinc-950 text-zinc-400">
            <tr>
              <th class="p-2">World</th>
              <th class="p-2">Filename</th>
              <th class="p-2">Size</th>
              <th class="p-2">Created</th>
              <th class="p-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {backups.map((backup) => (
              <tr key={backup.id} class="border-t border-zinc-800 text-zinc-200">
                <td class="p-2">{backup.worldName}</td>
                <td class="p-2 font-mono text-xs">{backup.filename}</td>
                <td class="p-2">{formatBytes(backup.size)}</td>
                <td class="p-2">{formatDate(backup.createdAt)}</td>
                <td class="p-2">
                  <div class="flex justify-end gap-2">
                    <Button onClick={() => void restore(backup)}>Restore</Button>
                    <Button variant="danger" onClick={() => void remove(backup)}>
                      Delete
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
            {backups.length === 0 ? (
              <tr>
                <td colspan={5} class="p-6 text-center text-zinc-500">
                  No backups yet
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
