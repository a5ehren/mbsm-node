import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_HEALTHCHECK } from "../../src/server/bedrock/healthcheck.ts";
import {
  BEDROCK_IMAGE,
  MANAGED_LABEL,
  SERVER_ID_LABEL,
  buildContainerSpec,
  type ServerRecord,
} from "../../src/server/docker/spec.ts";

const server: ServerRecord = {
  id: "server-id",
  name: "survival",
  containerId: null,
  version: "1.21.0",
  memoryMb: 1536,
  gamePort: 19132,
  udpStart: 20000,
  transport: "nethernet",
  healthcheck: DEFAULT_HEALTHCHECK,
  createdAt: 1,
  updatedAt: 1,
};

describe("buildContainerSpec", () => {
  it("builds the exact Bedrock container spec", () => {
    const spec = buildContainerSpec(server, "/host/data/server-id");
    expect(spec.Image).toBe(BEDROCK_IMAGE);
    expect(spec.Labels).toEqual({
      [MANAGED_LABEL]: "true",
      [SERVER_ID_LABEL]: "server-id",
    });
    expect(spec.Env).toEqual([
      "EULA=TRUE",
      "VERSION=1.21.0",
      "SERVER_PORT=19132",
      "SERVER_NAME=survival",
    ]);
    expect(spec.ExposedPorts?.["19132/tcp"]).toEqual({});
    expect(spec.ExposedPorts?.["19132/udp"]).toEqual({});
    expect(spec.HostConfig?.PortBindings?.["19132/tcp"]).toEqual([{ HostPort: "19132" }]);
    expect(spec.HostConfig?.PortBindings?.["19132/udp"]).toEqual([{ HostPort: "19132" }]);
    for (let index = 0; index < 16; index += 1) {
      const port = String(20000 + index);
      expect(spec.ExposedPorts?.[`${port}/udp`]).toEqual({});
      expect(spec.HostConfig?.PortBindings?.[`${port}/udp`]).toEqual([{ HostPort: port }]);
    }
    expect(spec.HostConfig?.Memory).toBe(1536 * 1024 * 1024);
    expect(spec.HostConfig?.Binds).toEqual(["/host/data/server-id:/data"]);
    expect(spec.HostConfig?.RestartPolicy).toEqual({ Name: "unless-stopped" });
    expect(spec.Healthcheck?.Test?.[0]).toBe("CMD-SHELL");
    expect(spec.Healthcheck?.Interval).toBe(30e9);
  });
});
