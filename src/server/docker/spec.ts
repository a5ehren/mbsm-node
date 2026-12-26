import { buildDockerHealthcheck, type HealthcheckConfig } from "../bedrock/healthcheck.ts";
import type { DockerContainerSpec } from "./client.ts";

export const BEDROCK_IMAGE = "itzg/minecraft-bedrock-server";
export const MANAGED_LABEL = "bds-manager.managed";
export const SERVER_ID_LABEL = "bds-manager.server-id";

export interface ServerRecord {
  id: string;
  name: string;
  containerId: string | null;
  version: string;
  memoryMb: number;
  gamePort: number;
  udpStart: number;
  transport: "nethernet" | "raknet";
  healthcheck: HealthcheckConfig;
  createdAt: number;
  updatedAt: number;
}

export function buildContainerSpec(
  server: ServerRecord,
  hostServerPath: string,
): DockerContainerSpec {
  const exposedPorts: Record<string, Record<string, never>> = {
    [`${server.gamePort}/tcp`]: {},
    [`${server.gamePort}/udp`]: {},
  };
  const portBindings: Record<string, Array<{ HostPort: string }>> = {
    [`${server.gamePort}/tcp`]: [{ HostPort: String(server.gamePort) }],
    [`${server.gamePort}/udp`]: [{ HostPort: String(server.gamePort) }],
  };
  for (let index = 0; index < 16; index += 1) {
    const port = server.udpStart + index;
    exposedPorts[`${port}/udp`] = {};
    portBindings[`${port}/udp`] = [{ HostPort: String(port) }];
  }
  return {
    Image: BEDROCK_IMAGE,
    Labels: {
      [MANAGED_LABEL]: "true",
      [SERVER_ID_LABEL]: server.id,
    },
    Env: [
      "EULA=TRUE",
      `VERSION=${server.version}`,
      `SERVER_PORT=${server.gamePort}`,
      `SERVER_NAME=${server.name}`,
    ],
    ExposedPorts: exposedPorts,
    HostConfig: {
      Memory: server.memoryMb * 1024 * 1024,
      Binds: [`${hostServerPath}:/data`],
      PortBindings: portBindings,
      RestartPolicy: { Name: "unless-stopped" },
    },
    Healthcheck: buildDockerHealthcheck(server.healthcheck),
  };
}
