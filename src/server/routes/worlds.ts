import { Hono } from "hono";
import type { WorldService } from "../bedrock/worlds.ts";

export function createWorldRoutes(worlds: WorldService) {
  return new Hono()
    .get("/servers/:id/worlds", async (c) => {
      return c.json(await worlds.listWorlds(c.req.param("id")));
    })
    .post("/servers/:id/worlds/:name/enable", async (c) => {
      return c.json(await worlds.enableWorld(c.req.param("id"), c.req.param("name")));
    })
    .delete("/servers/:id/worlds/:name", async (c) => {
      await worlds.deleteWorld(c.req.param("id"), c.req.param("name"));
      return c.json({ deleted: true });
    });
}
