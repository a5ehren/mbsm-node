import { useCallback, useEffect, useState } from "preact/hooks";
import { apiJson } from "../api";
import { Button, Field, TextArea, TextInput } from "../components/controls";

type Notify = (kind: "success" | "error", text: string) => void;
type SettingsMap = Record<string, string>;

export function Settings(props: { notify: Notify }) {
  const [settings, setSettings] = useState<SettingsMap>({});
  const [wireguard, setWireguard] = useState({ vpsConfig: "", homeConfig: "" });
  const refresh = useCallback(async () => {
    try {
      const [settingsBody, wireguardBody] = await Promise.all([
        apiJson<{ settings: SettingsMap }>("/api/settings"),
        apiJson<{ vpsConfig: string; homeConfig: string }>("/api/wireguard"),
      ]);
      setSettings(settingsBody.settings);
      setWireguard(wireguardBody);
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Unable to load settings");
    }
  }, [props.notify]);
  useEffect(() => void refresh(), [refresh]);

  const save = async () => {
    try {
      await apiJson("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          public_ip: settings.public_ip ?? "",
          udp_range_base: settings.udp_range_base ?? "",
          wg_public_iface: settings.wg_public_iface ?? "",
          wg_interface: settings.wg_interface ?? "",
          wg_home_ip: settings.wg_home_ip ?? "",
        }),
      });
      props.notify("success", "Settings saved");
      await refresh();
    } catch (error) {
      props.notify("error", error instanceof Error ? error.message : "Save failed");
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      props.notify("success", `${label} copied`);
    } catch {
      props.notify("error", "Clipboard copy failed");
    }
  };

  const field = (key: string, label: string) => (
    <Field label={label}>
      <TextInput
        value={settings[key] ?? ""}
        onInput={(e) => setSettings({ ...settings, [key]: e.currentTarget.value })}
      />
    </Field>
  );

  return (
    <main class="mx-auto max-w-7xl p-4">
      <h1 class="mb-5 text-2xl font-semibold text-zinc-100">Settings</h1>
      <div class="grid gap-4 xl:grid-cols-[420px_1fr]">
        <section class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
          <h2 class="mb-4 font-medium text-zinc-100">Network</h2>
          <div class="flex flex-col gap-3">
            {field("public_ip", "VPS public IP")}
            {field("udp_range_base", "UDP range base")}
            {field("wg_public_iface", "WireGuard public interface")}
            {field("wg_interface", "WireGuard interface")}
            {field("wg_home_ip", "Home WireGuard IP")}
            <Button variant="primary" onClick={() => void save()}>
              Save settings
            </Button>
          </div>
        </section>
        <section class="grid gap-4 lg:grid-cols-2">
          {(
            [
              ["VPS wg0.conf", wireguard.vpsConfig],
              ["Home wg0.conf", wireguard.homeConfig],
            ] as const
          ).map(([label, text]) => (
            <article key={label} class="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
              <div class="mb-3 flex items-center justify-between">
                <h2 class="font-medium text-zinc-100">{label}</h2>
                <Button onClick={() => void copy(text, label)}>Copy</Button>
              </div>
              <TextArea readonly class="h-[520px] w-full text-xs" value={text} />
            </article>
          ))}
        </section>
      </div>
    </main>
  );
}
