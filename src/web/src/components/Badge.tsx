import type { ComponentChildren } from "preact";

const tones: Record<string, string> = {
  green: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  red: "border-red-500/40 bg-red-500/10 text-red-300",
  yellow: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  blue: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  purple: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  gray: "border-zinc-600 bg-zinc-800 text-zinc-300",
};

function toneFor(value: string): string {
  const normalized = value.toLowerCase();
  if (["running", "healthy", "enabled", "websocket", "bp+rp"].includes(normalized))
    return tones.green;
  if (["stopped", "exited", "unhealthy", "missing", "error"].includes(normalized)) return tones.red;
  if (["starting", "created", "polling", "bp"].includes(normalized)) return tones.yellow;
  if (["nethernet", "rp"].includes(normalized)) return tones.blue;
  if (["raknet"].includes(normalized)) return tones.purple;
  return tones.gray;
}

export function Badge(props: { children: ComponentChildren; tone?: string }) {
  const value =
    typeof props.children === "string" || typeof props.children === "number"
      ? String(props.children)
      : "";
  return (
    <span
      class={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${props.tone ? tones[props.tone] : toneFor(value)}`}
    >
      {props.children}
    </span>
  );
}
