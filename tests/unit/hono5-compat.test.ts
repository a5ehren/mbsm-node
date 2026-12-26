import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import { describe, expect, it } from "vite-plus/test";

describe("Hono 5 adapter compatibility", () => {
  it("typechecks and initializes @hono/node-ws", () => {
    const app = new Hono();
    const nodeWebSocket = createNodeWebSocket({ app });
    expect(typeof nodeWebSocket.upgradeWebSocket).toBe("function");
    expect(typeof nodeWebSocket.injectWebSocket).toBe("function");
  });
});
