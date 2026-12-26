import type {
  ComponentChildren,
  InputHTMLAttributes,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from "preact";

export function Field(props: { label: string; children: ComponentChildren }) {
  return (
    <label class="flex flex-col gap-1 text-sm text-zinc-300">
      <span>{props.label}</span>
      {props.children}
    </label>
  );
}

function extraClass(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function TextInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const { class: extra, ...rest } = props;
  return (
    <input
      {...rest}
      class={`rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-emerald-500 ${extraClass(extra)}`}
    />
  );
}

export function TextArea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const { class: extra, ...rest } = props;
  return (
    <textarea
      {...rest}
      class={`rounded border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-zinc-100 outline-none focus:border-emerald-500 ${extraClass(extra)}`}
    />
  );
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  const { class: extra, ...rest } = props;
  return (
    <select
      {...rest}
      class={`rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-emerald-500 ${extraClass(extra)}`}
    />
  );
}

export function Button(props: {
  children: ComponentChildren;
  onClick?: () => void;
  type?: "button" | "submit";
  variant?: "primary" | "danger" | "secondary";
  disabled?: boolean;
}) {
  const variant = props.variant ?? "secondary";
  return (
    <button
      type={props.type ?? "button"}
      disabled={props.disabled}
      onClick={props.onClick}
      class={`rounded px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
        variant === "primary"
          ? "bg-emerald-600 text-white hover:bg-emerald-500"
          : variant === "danger"
            ? "bg-red-700 text-white hover:bg-red-600"
            : "bg-zinc-800 text-zinc-200 hover:bg-zinc-700"
      }`}
    >
      {props.children}
    </button>
  );
}
