import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { PlayerService } from "../bedrock/players.ts";
import { HttpError, zodErrorHook } from "../errors.ts";

const commandSchema = z.object({ command: z.string().min(1) });

async function optionalJson(c: Context): Promise<{ reason?: string }> {
  try {
    const body = (await c.req.json()) as { reason?: unknown };
    if (body.reason !== undefined && typeof body.reason !== "string") {
      throw new HttpError(400, "VALIDATION_ERROR", "reason must be a string");
    }
    return { reason: body.reason };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return {};
  }
}

export function createPlayerRoutes(players: PlayerService) {
  const action = (actionName: "kick" | "ban" | "op" | "deop") => async (c: Context) => {
    const body = await optionalJson(c);
    const result = await players.playerAction(
      c.req.param("id") ?? "",
      c.req.param("name") ?? "",
      actionName,
      body.reason,
    );
    return c.json({ result });
  };
  return new Hono()
    .post("/servers/:id/command", zValidator("json", commandSchema, zodErrorHook), async (c) => {
      const result = await players.sendCommand(c.req.param("id"), c.req.valid("json").command);
      return c.json({ result });
    })
    .get("/servers/:id/players", async (c) => {
      return c.json(await players.listPlayers(c.req.param("id")));
    })
    .post("/servers/:id/players/:name/kick", action("kick"))
    .post("/servers/:id/players/:name/ban", action("ban"))
    .post("/servers/:id/players/:name/op", action("op"))
    .post("/servers/:id/players/:name/deop", action("deop"));
}
