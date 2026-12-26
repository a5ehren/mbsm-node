import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { healthcheckConfigSchema } from "../bedrock/healthcheck.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { zodErrorHook } from "../errors.ts";

const createServerSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1).optional(),
  memoryMb: z.coerce.number().int().min(128).optional(),
  gamePort: z.coerce.number().int().min(1024).max(65535).optional(),
  udpStart: z.coerce.number().int().min(1024).max(65520).optional(),
  transport: z.enum(["nethernet", "raknet"]).optional(),
  healthcheck: healthcheckConfigSchema.optional(),
  start: z.boolean().optional(),
});

const importServerSchema = z.object({
  containerId: z.string().min(1),
  name: z.string().min(1).optional(),
});

const nameSchema = z.object({ name: z.string().min(1) });
const versionSchema = z.object({ version: z.string().min(1) });
const memorySchema = z.object({ memoryMb: z.coerce.number().int().min(128) });
const portSchema = z.object({
  gamePort: z.coerce.number().int().min(1024).max(65535),
  udpStart: z.coerce.number().int().min(1024).max(65520).optional(),
});
const transportSchema = z.object({ transport: z.enum(["nethernet", "raknet"]) });
const configSchema = z
  .object({
    properties: z.record(z.string(), z.string()).optional(),
    content: z.string().optional(),
  })
  .refine((value) => value.properties !== undefined || value.content !== undefined, {
    message: "properties or content is required",
  });
const logsQuerySchema = z.object({
  tail: z.coerce.number().int().positive().optional(),
});

export function createServerRoutes(lifecycle: ServerLifecycleService) {
  return new Hono()
    .get("/servers", async (c) => c.json({ servers: await lifecycle.listServersWithStatus() }))
    .get("/servers/unmanaged", async (c) => {
      return c.json({ containers: await lifecycle.listUnmanagedContainers() });
    })
    .get("/servers/:id", async (c) =>
      c.json({ server: await lifecycle.getServerWithStatus(c.req.param("id")) }),
    )
    .post("/servers", zValidator("json", createServerSchema, zodErrorHook), async (c) => {
      const server = await lifecycle.createServer(c.req.valid("json"));
      return c.json({ server }, 201);
    })
    .post("/servers/import", zValidator("json", importServerSchema, zodErrorHook), async (c) => {
      const server = await lifecycle.importServer(c.req.valid("json"));
      return c.json({ server }, 201);
    })
    .post("/servers/:id/start", async (c) => {
      await lifecycle.startServer(c.req.param("id"));
      return c.json({ status: "running" });
    })
    .post("/servers/:id/stop", async (c) => {
      await lifecycle.stopServer(c.req.param("id"));
      return c.json({ status: "stopped" });
    })
    .post("/servers/:id/restart", async (c) => {
      await lifecycle.restartServer(c.req.param("id"));
      return c.json({ status: "running" });
    })
    .post("/servers/:id/rename", zValidator("json", nameSchema, zodErrorHook), async (c) => {
      const server = await lifecycle.renameServer(c.req.param("id"), c.req.valid("json").name);
      return c.json({ server });
    })
    .post("/servers/:id/version", zValidator("json", versionSchema, zodErrorHook), async (c) => {
      const server = await lifecycle.updateVersion(c.req.param("id"), c.req.valid("json").version);
      return c.json({ server });
    })
    .put("/servers/:id/memory", zValidator("json", memorySchema, zodErrorHook), async (c) => {
      const server = await lifecycle.updateMemory(c.req.param("id"), c.req.valid("json").memoryMb);
      return c.json({ server });
    })
    .put("/servers/:id/port", zValidator("json", portSchema, zodErrorHook), async (c) => {
      const input = c.req.valid("json");
      const server = await lifecycle.updatePort(c.req.param("id"), input.gamePort, input.udpStart);
      return c.json({ server });
    })
    .put("/servers/:id/transport", zValidator("json", transportSchema, zodErrorHook), async (c) => {
      const server = await lifecycle.updateTransport(
        c.req.param("id"),
        c.req.valid("json").transport,
      );
      return c.json({ server });
    })
    .put(
      "/servers/:id/healthcheck",
      zValidator("json", healthcheckConfigSchema, zodErrorHook),
      async (c) => {
        const server = await lifecycle.updateHealthcheck(c.req.param("id"), c.req.valid("json"));
        return c.json({ server });
      },
    )
    .get("/servers/:id/healthcheck", (c) => {
      return c.json({ healthcheck: lifecycle.getHealthcheck(c.req.param("id")) });
    })
    .get("/servers/:id/config", async (c) => {
      return c.json(await lifecycle.getConfig(c.req.param("id")));
    })
    .put("/servers/:id/config", zValidator("json", configSchema, zodErrorHook), async (c) => {
      return c.json(await lifecycle.updateConfig(c.req.param("id"), c.req.valid("json")));
    })
    .get("/servers/:id/logs", zValidator("query", logsQuerySchema, zodErrorHook), async (c) => {
      const logs = await lifecycle.getLogs(c.req.param("id"), c.req.valid("query").tail);
      return c.json({ logs });
    })
    .delete("/servers/:id", async (c) => {
      await lifecycle.deleteServer(c.req.param("id"), {
        deleteData: c.req.query("deleteData") === "true",
      });
      return c.json({ deleted: true });
    });
}
