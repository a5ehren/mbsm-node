import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson, apiUpload, formatBytes, formatDate, type FileEntryDto } from "../api";
import { Button, TextArea } from "../components/controls";
import { Modal } from "../components/Modal";

type Notify = (kind: "success" | "error", text: string) => void;

function parentPath(path: string): string {
  return path.split("/").slice(0, -1).join("/");
}

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

export function FilesTab(props: { serverId: string; notify: Notify }) {
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<FileEntryDto[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editorPath, setEditorPath] = useState("");
  const [editorContent, setEditorContent] = useState("");
  const [dragging, setDragging] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const body = await apiJson<{ entries: FileEntryDto[] }>(
        `/api/servers/${props.serverId}/files?path=${encodeURIComponent(currentPath)}`,
      );
      setEntries(
        body.entries.sort((a, b) =>
          a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
        ),
      );
      setSelected(new Set());
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to list files");
    }
  }, [props.serverId, currentPath, props.notify]);
  useEffect(() => void refresh(), [refresh]);

  const request = async (path: string, body: unknown, message: string) => {
    try {
      await apiJson(`/api/servers/${props.serverId}/files${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      props.notify("success", message);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "File operation failed");
    }
  };

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    try {
      await apiUpload(
        `/api/servers/${props.serverId}/files/upload?path=${encodeURIComponent(currentPath)}`,
        files,
      );
      props.notify("success", `Uploaded ${files.length} file${files.length === 1 ? "" : "s"}`);
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Upload failed");
    }
  };

  const openEditor = async (path: string) => {
    try {
      const body = await apiJson<{ content: string }>(
        `/api/servers/${props.serverId}/files/content?path=${encodeURIComponent(path)}`,
      );
      setEditorPath(path);
      setEditorContent(body.content);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to open file");
    }
  };

  const saveEditor = async () => {
    try {
      await apiJson(`/api/servers/${props.serverId}/files/content`, {
        method: "PUT",
        body: JSON.stringify({ path: editorPath, content: editorContent }),
      });
      props.notify("success", "File saved");
      setEditorPath("");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Save failed");
    }
  };

  const deleteEntry = async (entry: FileEntryDto) => {
    if (!confirm(`Delete ${entry.path}?`)) return;
    try {
      await apiJson(`/api/servers/${props.serverId}/files?path=${encodeURIComponent(entry.path)}`, {
        method: "DELETE",
      });
      props.notify("success", "Deleted");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Delete failed");
    }
  };

  const createFolder = () => {
    const name = prompt("Folder name");
    if (name?.trim())
      void request("/folder", { path: joinPath(currentPath, name.trim()) }, "Folder created");
  };

  const renameEntry = (entry: FileEntryDto) => {
    const name = prompt("New name", entry.name);
    if (!name?.trim() || name === entry.name) return;
    void request(
      "/rename",
      { from: entry.path, to: joinPath(parentPath(entry.path), name.trim()) },
      "Renamed",
    );
  };

  const zipSelected = () => {
    if (selected.size === 0) return;
    const destination = joinPath(currentPath, `archive-${Date.now()}.zip`);
    void request("/zip", { paths: [...selected], destination }, "Archive created");
  };

  const crumbs = currentPath ? currentPath.split("/") : [];

  return (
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
        void uploadFiles([...(event.dataTransfer?.files ?? [])]);
      }}
    >
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1 text-sm">
          <button
            type="button"
            class="text-emerald-400 hover:underline"
            onClick={() => setCurrentPath("")}
          >
            root
          </button>
          {crumbs.map((part, index) => (
            <span key={index}>
              <span class="text-zinc-600">/</span>
              <button
                type="button"
                class="text-emerald-400 hover:underline"
                onClick={() => setCurrentPath(crumbs.slice(0, index + 1).join("/"))}
              >
                {part}
              </button>
            </span>
          ))}
        </div>
        <div class="flex flex-wrap gap-2">
          <label class="cursor-pointer rounded bg-zinc-800 px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-700">
            Upload
            <input
              type="file"
              multiple
              class="hidden"
              onChange={(e) => void uploadFiles([...(e.currentTarget.files ?? [])])}
            />
          </label>
          <Button onClick={createFolder}>New folder</Button>
          <Button disabled={selected.size === 0} onClick={zipSelected}>
            Zip selected
          </Button>
        </div>
      </div>
      <p class="mb-3 text-xs text-zinc-500">
        Drag files here to upload. Select entries to create a zip archive.
      </p>
      <div class="overflow-x-auto rounded-lg border border-zinc-800">
        <table class="w-full text-left text-sm">
          <thead class="bg-zinc-950 text-zinc-400">
            <tr>
              <th class="p-2">
                <input
                  type="checkbox"
                  checked={selected.size === entries.length && entries.length > 0}
                  onChange={(e) =>
                    setSelected(
                      e.currentTarget.checked
                        ? new Set(entries.map((entry) => entry.path))
                        : new Set(),
                    )
                  }
                />
              </th>
              <th class="p-2">Name</th>
              <th class="p-2">Size</th>
              <th class="p-2">Modified</th>
              <th class="p-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.path} class="border-t border-zinc-800 text-zinc-200">
                <td class="p-2">
                  <input
                    type="checkbox"
                    checked={selected.has(entry.path)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.currentTarget.checked) next.add(entry.path);
                      else next.delete(entry.path);
                      setSelected(next);
                    }}
                  />
                </td>
                <td class="p-2">
                  <button
                    type="button"
                    class="hover:text-emerald-300"
                    onClick={() =>
                      entry.type === "directory"
                        ? setCurrentPath(entry.path)
                        : void openEditor(entry.path)
                    }
                  >
                    {entry.type === "directory" ? "📁" : "📄"} {entry.name}
                  </button>
                </td>
                <td class="p-2 text-zinc-400">
                  {entry.type === "file" ? formatBytes(entry.size) : "—"}
                </td>
                <td class="p-2 text-zinc-400">
                  {entry.modifiedAt ? formatDate(entry.modifiedAt) : "—"}
                </td>
                <td class="p-2">
                  <div class="flex justify-end gap-1">
                    {entry.type === "file" ? (
                      <Button onClick={() => void openEditor(entry.path)}>Edit</Button>
                    ) : null}
                    {entry.type === "file" ? (
                      <Button
                        onClick={() => {
                          location.href = `/api/servers/${props.serverId}/files/download?path=${encodeURIComponent(entry.path)}`;
                        }}
                      >
                        Download
                      </Button>
                    ) : null}
                    {entry.name.endsWith(".zip") ? (
                      <Button
                        onClick={() =>
                          void request("/unzip", { path: entry.path }, "Archive extracted")
                        }
                      >
                        Unzip
                      </Button>
                    ) : null}
                    <Button onClick={() => renameEntry(entry)}>Rename</Button>
                    <Button variant="danger" onClick={() => void deleteEntry(entry)}>
                      Delete
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
            {entries.length === 0 ? (
              <tr>
                <td colspan={5} class="p-6 text-center text-zinc-500">
                  Empty directory
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <Modal
        title={`Edit ${editorPath}`}
        open={Boolean(editorPath)}
        onClose={() => setEditorPath("")}
        wide
      >
        <TextArea
          class="h-[55vh] w-full"
          spellcheck={false}
          value={editorContent}
          onInput={(e) => setEditorContent(e.currentTarget.value)}
        />
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={() => setEditorPath("")}>Cancel</Button>
          <Button variant="primary" onClick={() => void saveEditor()}>
            Save
          </Button>
        </div>
      </Modal>
    </section>
  );
}
