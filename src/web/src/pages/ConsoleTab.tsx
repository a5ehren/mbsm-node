import { useEffect, useRef, useState } from "preact/hooks";
import { apiJson, useConsoleSocket, type PlayerDto } from "../api";
import { Badge } from "../components/Badge";
import { Button, TextInput } from "../components/controls";

export function ConsoleTab(props: {
  serverId: string;
  notify: (kind: "success" | "error", text: string) => void;
}) {
  const consoleState = useConsoleSocket(props.serverId, true);
  const [players, setPlayers] = useState<PlayerDto[]>([]);
  const [command, setCommand] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const outputRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    outputRef.current?.scrollTo({ top: outputRef.current.scrollHeight });
  }, [consoleState.lines.length]);

  const refreshPlayers = async () => {
    try {
      const body = await apiJson<{ players: PlayerDto[] }>(
        `/api/servers/${props.serverId}/players`,
      );
      setPlayers(body.players);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to load players");
    }
  };
  useEffect(() => void refreshPlayers(), [props.serverId]);

  const submitCommand = (event: Event) => {
    event.preventDefault();
    const value = command.trim();
    if (!value) return;
    consoleState.sendCommand(value);
    setHistory((current) => [value, ...current.filter((item) => item !== value)].slice(0, 50));
    setHistoryIndex(-1);
    setCommand("");
  };

  const commandKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = Math.min(historyIndex + 1, history.length - 1);
      if (history[next]) {
        setHistoryIndex(next);
        setCommand(history[next]);
      }
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = historyIndex - 1;
      setHistoryIndex(next);
      setCommand(next >= 0 ? history[next] : "");
    }
  };

  const playerAction = async (name: string, action: "kick" | "ban" | "op" | "deop") => {
    try {
      await apiJson(
        `/api/servers/${props.serverId}/players/${encodeURIComponent(name)}/${action}`,
        {
          method: "POST",
          body: "{}",
        },
      );
      props.notify("success", `${action} sent to ${name}`);
      await refreshPlayers();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Player action failed");
    }
  };

  return (
    <div class="grid gap-4 xl:grid-cols-[1fr_320px]">
      <section class="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
        <div class="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
          <div class="flex items-center gap-2">
            <h2 class="font-medium text-zinc-100">Console</h2>
            <Badge>{consoleState.mode}</Badge>
          </div>
          <Button onClick={consoleState.clear}>Clear</Button>
        </div>
        <div ref={outputRef} class="h-[520px] overflow-y-auto p-3 font-mono text-xs leading-5">
          {consoleState.lines.length === 0 ? (
            <div class="text-zinc-600">Waiting for server output…</div>
          ) : null}
          {consoleState.lines.map((line, index) => (
            <pre
              key={`${index}-${line.text.slice(0, 10)}`}
              class={`whitespace-pre-wrap break-words ${line.stream === "stderr" ? "text-red-300" : line.stream === "command" ? "text-emerald-300" : line.stream === "error" ? "text-amber-300" : "text-zinc-300"}`}
            >
              {line.text}
            </pre>
          ))}
        </div>
        <form class="flex gap-2 border-t border-zinc-800 p-3" onSubmit={submitCommand}>
          <TextInput
            class="flex-1 font-mono"
            placeholder="Type a Bedrock command…"
            value={command}
            onInput={(e) => setCommand(e.currentTarget.value)}
            onKeyDown={commandKey}
          />
          <Button type="submit" variant="primary">
            Send
          </Button>
        </form>
      </section>
      <aside class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <div class="mb-3 flex items-center justify-between">
          <h2 class="font-medium text-zinc-100">Online players</h2>
          <Button onClick={() => void refreshPlayers()}>Refresh</Button>
        </div>
        <p class="mb-3 text-sm text-zinc-400">
          {players.filter((player) => player.online).length} online
        </p>
        <div class="flex flex-col gap-2">
          {players.length === 0 ? (
            <p class="text-sm text-zinc-500">No players reported yet.</p>
          ) : null}
          {players.map((player) => {
            const gamertag =
              typeof player.profile?.gamertag === "string" ? player.profile.gamertag : "";
            const xuid = typeof player.profile?.xuid === "string" ? player.profile.xuid : "";
            return (
              <div key={player.name} class="rounded border border-zinc-800 bg-zinc-950 p-3">
                <div class="mb-1 flex items-center justify-between gap-2">
                  <strong class="text-sm text-zinc-100">{player.name}</strong>
                  <Badge>{player.online ? "online" : "offline"}</Badge>
                </div>
                {gamertag || xuid ? (
                  <div class="mb-2 text-xs text-zinc-500">
                    {gamertag} {xuid ? `· XUID ${xuid}` : ""}
                  </div>
                ) : null}
                <div class="flex flex-wrap gap-1">
                  <Button onClick={() => void playerAction(player.name, "op")}>Op</Button>
                  <Button onClick={() => void playerAction(player.name, "deop")}>Deop</Button>
                  <Button onClick={() => void playerAction(player.name, "kick")}>Kick</Button>
                  <Button variant="danger" onClick={() => void playerAction(player.name, "ban")}>
                    Ban
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </aside>
    </div>
  );
}
