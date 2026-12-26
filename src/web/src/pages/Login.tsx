import { useEffect, useState } from "preact/hooks";
import { apiFetch } from "../api";
import { Button, Field, TextInput } from "../components/controls";

export function Login(props: { onLogin: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [remaining, setRemaining] = useState<number | null>(null);
  const [retryAfter, setRetryAfter] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (retryAfter <= 0) return;
    const timer = window.setInterval(() => setRetryAfter((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearInterval(timer);
  }, [retryAfter > 0]);

  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await apiFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      const body = (await response.json()) as {
        retryAfterSeconds?: number;
        remainingAttempts?: number;
        error?: string;
      };
      if (response.ok) {
        props.onLogin();
        return;
      }
      if (response.status === 429) setRetryAfter(body.retryAfterSeconds ?? 0);
      setRemaining(body.remainingAttempts ?? null);
      setError(body.error ?? "Login failed");
    } catch {
      setError("Unable to reach the server");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="flex min-h-screen items-center justify-center bg-zinc-950 p-4">
      <form
        onSubmit={submit}
        class="w-full max-w-sm rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl"
      >
        <div class="mb-6 text-center">
          <div class="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-600 text-xl font-bold">
            MB
          </div>
          <h1 class="text-xl font-semibold text-zinc-100">Bedrock Server Manager</h1>
          <p class="mt-1 text-sm text-zinc-400">Sign in to manage your Minecraft servers</p>
        </div>
        <Field label="Password">
          <TextInput
            type="password"
            value={password}
            autofocus
            onInput={(event) => setPassword(event.currentTarget.value)}
          />
        </Field>
        {error ? (
          <div class="mt-3 rounded border border-red-800 bg-red-950/60 px-3 py-2 text-sm text-red-200">
            {error}
          </div>
        ) : null}
        {remaining !== null ? (
          <p class="mt-2 text-xs text-amber-300">{remaining} attempts remaining before lockout</p>
        ) : null}
        {retryAfter > 0 ? (
          <p class="mt-2 text-xs text-red-300">Locked out. Retry in {retryAfter}s.</p>
        ) : null}
        <Button type="submit" variant="primary" disabled={busy || retryAfter > 0 || !password}>
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </main>
  );
}
