import { Hono, type Context } from "hono";
import { HttpError } from "../errors.ts";
import type { BackupService } from "../files/archive.ts";

async function optionalJson(c: Context): Promise<{ worldName?: string }> {
  try {
    const body = (await c.req.json()) as { worldName?: unknown };
    if (body.worldName !== undefined && typeof body.worldName !== "string") {
      throw new HttpError(400, "VALIDATION_ERROR", "worldName must be a string");
    }
    return { worldName: body.worldName };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return {};
  }
}

export function createBackupRoutes(backups: BackupService) {
  return new Hono()
    .get("/servers/:id/backups", async (c) => {
      return c.json({ backups: await backups.listBackups(c.req.param("id")) });
    })
    .post("/servers/:id/backups", async (c) => {
      const body = await optionalJson(c);
      return c.json({ backup: await backups.createBackup(c.req.param("id"), body.worldName) }, 201);
    })
    .post("/servers/:id/backups/:backupId/restore", async (c) => {
      const body = await optionalJson(c);
      return c.json(await backups.restoreBackup(c.req.param("id"), c.req.param("backupId"), body));
    })
    .delete("/servers/:id/backups/:backupId", async (c) => {
      await backups.deleteBackup(c.req.param("id"), c.req.param("backupId"));
      return c.json({ deleted: true });
    });
}
