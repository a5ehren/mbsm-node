export interface ToastMessage {
  id: number;
  kind: "success" | "error" | "info";
  text: string;
}

export function ToastStack(props: { toasts: ToastMessage[]; dismiss: (id: number) => void }) {
  return (
    <div class="fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2">
      {props.toasts.map((toast) => (
        <button
          key={toast.id}
          type="button"
          class={`rounded-lg border px-4 py-3 text-left text-sm shadow-lg ${
            toast.kind === "success"
              ? "border-emerald-600 bg-emerald-950 text-emerald-100"
              : toast.kind === "error"
                ? "border-red-600 bg-red-950 text-red-100"
                : "border-sky-600 bg-sky-950 text-sky-100"
          }`}
          onClick={() => props.dismiss(toast.id)}
        >
          {toast.text}
        </button>
      ))}
    </div>
  );
}
