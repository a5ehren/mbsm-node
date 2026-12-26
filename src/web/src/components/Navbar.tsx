export function Navbar(props: {
  path: string;
  navigate: (path: string) => void;
  logout: () => void;
}) {
  const link = (href: string, label: string) => (
    <button
      type="button"
      class={`rounded px-3 py-2 text-sm ${props.path === href ? "bg-emerald-600 text-white" : "text-zinc-300 hover:bg-zinc-800"}`}
      onClick={() => props.navigate(href)}
    >
      {label}
    </button>
  );
  return (
    <nav class="flex items-center justify-between border-b border-zinc-800 bg-zinc-950 px-4 py-3">
      <div class="flex items-center gap-3">
        <div class="flex h-8 w-8 items-center justify-center rounded bg-emerald-600 font-bold text-white">
          MB
        </div>
        <span class="font-semibold text-zinc-100">Bedrock Server Manager</span>
        {link("/", "Dashboard")}
        {link("/settings", "Settings")}
      </div>
      <button
        type="button"
        class="rounded px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-white"
        onClick={props.logout}
      >
        Log out
      </button>
    </nav>
  );
}
