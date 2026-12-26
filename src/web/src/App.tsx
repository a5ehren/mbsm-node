import { useCallback, useEffect, useState } from "preact/hooks";
import { apiFetch, setUnauthorizedHandler } from "./api";
import { Navbar } from "./components/Navbar";
import { ToastStack, type ToastMessage } from "./components/Toast";
import { Dashboard } from "./pages/Dashboard";
import { Login } from "./pages/Login";
import { ServerDetail } from "./pages/ServerDetail";
import { Settings } from "./pages/Settings";

let toastId = 0;

function currentPath(): string {
  return location.pathname || "/";
}

export function App() {
  const [authState, setAuthState] = useState<"loading" | "authenticated" | "login">("loading");
  const [path, setPath] = useState(currentPath());
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const navigate = useCallback((next: string) => {
    history.pushState(null, "", next);
    setPath(next);
  }, []);
  useEffect(() => {
    const pop = () => setPath(currentPath());
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, []);

  const notify = useCallback((kind: "success" | "error" | "info", text: string) => {
    const id = ++toastId;
    setToasts((current) => [...current, { id, kind, text }].slice(-5));
    window.setTimeout(
      () => setToasts((current) => current.filter((toast) => toast.id !== id)),
      5000,
    );
  }, []);

  const logout = useCallback(async () => {
    await apiFetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setAuthState("login");
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => setAuthState("login"));
  }, []);
  useEffect(() => {
    void apiFetch("/api/auth/status")
      .then(async (response) => {
        const body = (await response.json()) as { authenticated?: boolean };
        setAuthState(body.authenticated ? "authenticated" : "login");
      })
      .catch(() => setAuthState("login"));
  }, []);

  if (authState === "loading") {
    return (
      <main class="flex min-h-screen items-center justify-center bg-zinc-950 text-zinc-400">
        Loading…
      </main>
    );
  }
  if (authState === "login") return <Login onLogin={() => setAuthState("authenticated")} />;

  const serverMatch = /^\/servers\/([^/]+)/.exec(path);
  return (
    <div class="min-h-screen bg-zinc-950 text-zinc-100">
      <Navbar path={path} navigate={navigate} logout={() => void logout()} />
      {serverMatch ? (
        <ServerDetail
          serverId={decodeURIComponent(serverMatch[1])}
          navigate={navigate}
          notify={notify}
        />
      ) : path === "/settings" ? (
        <Settings notify={notify} />
      ) : (
        <Dashboard navigate={navigate} notify={notify} />
      )}
      <ToastStack
        toasts={toasts}
        dismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))}
      />
    </div>
  );
}
