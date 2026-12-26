import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { generateWireGuardConfigs } from "../bedrock/wireguard.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { zodErrorHook } from "../errors.ts";

const settingsSchema = z.object({
  public_ip: z.string().optional(),
  udp_range_base: z.string().optional(),
  wg_public_iface: z.string().optional(),
  wg_interface: z.string().optional(),
  wg_home_ip: z.string().optional(),
});

export function createSettingsRoutes(lifecycle: ServerLifecycleService) {
  return new Hono()
    .get("/settings", (c) => c.json({ settings: lifecycle.getSettings() }))
    .put("/settings", zValidator("json", settingsSchema, zodErrorHook), async (c) => {
      return c.json({ settings: await lifecycle.updateSettings(c.req.valid("json")) });
    })
    .get("/wireguard", (c) => {
      const settings = lifecycle.getSettings();
      const configs = generateWireGuardConfigs(
        {
          publicIp: settings.public_ip,
          publicIface: settings.wg_public_iface,
          wgInterface: settings.wg_interface,
          homeIp: settings.wg_home_ip,
        },
        lifecycle.listServers().map((server) => ({
          name: server.name,
          gamePort: server.gamePort,
          udpStart: server.udpStart,
          transport: server.transport,
        })),
      );
      return c.json(configs);
    });
}
