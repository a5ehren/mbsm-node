import type { ComponentChildren } from "preact";

export function Modal(props: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ComponentChildren;
  wide?: boolean;
}) {
  if (!props.open) return null;
  return (
    <div
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={props.onClose}
    >
      <div
        class={`max-h-[90vh] overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-900 p-5 shadow-2xl ${props.wide ? "w-full max-w-3xl" : "w-full max-w-lg"}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div class="mb-4 flex items-center justify-between">
          <h2 class="text-lg font-semibold text-zinc-100">{props.title}</h2>
          <button
            class="rounded px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
            onClick={props.onClose}
            type="button"
          >
            ✕
          </button>
        </div>
        {props.children}
      </div>
    </div>
  );
}
