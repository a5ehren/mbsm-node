import { Hono, type Context } from "hono";
import path from "node:path";
import type { AddonService } from "../bedrock/addons.ts";
import type { AppConfig } from "../config.ts";
import { HttpError } from "../errors.ts";
import { parseStreamingUpload } from "../files/upload.ts";

async function optionalEnabled(c: Context): Promise<{ enabled?: boolean }> {
  try {
    const body = (await c.req.json()) as { enabled?: unknown };
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      throw new HttpError(400, "VALIDATION_ERROR", "enabled must be a boolean");
    }
    return { enabled: body.enabled };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return {};
  }
}

export function createAddonRoutes(addons: AddonService, config: AppConfig) {
  return new Hono()
    .get("/servers/:id/addons", async (c) => {
      return c.json(await addons.listAddons(c.req.param("id")));
    })
    .post("/servers/:id/addons/upload", async (c) => {
      const parsed = await parseStreamingUpload(c, {
        tmpDir: path.join(config.dataDir, ".tmp"),
        maxBytes: config.maxUploadMb * 1024 * 1024,
      });
      try {
        const results = [];
        for (const file of parsed.files) {
          results.push(
            await addons.installPackage(c.req.param("id"), {
              tempPath: file.tempPath,
              filename: file.filename,
            }),
          );
        }
        return c.json({ results }, 201);
      } finally {
        await parsed.cleanup();
      }
    })
    .post("/servers/:id/addons/:addonId/toggle", async (c) => {
      const body = await optionalEnabled(c);
      return c.json({
        addon: await addons.toggleAddon(c.req.param("id"), c.req.param("addonId"), body.enabled),
      });
    })
    .delete("/servers/:id/addons/:addonId", async (c) => {
      await addons.deleteAddon(c.req.param("id"), c.req.param("addonId"));
      return c.json({ deleted: true });
    });
}
