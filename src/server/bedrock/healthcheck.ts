import { z } from "zod";

export const healthcheckConfigSchema = z
  .object({
    mode: z.enum(["auto", "custom", "disabled"]),
    test: z.array(z.string().min(1)).optional(),
    interval: z.coerce.number().int().min(5).max(3600).default(30),
    timeout: z.coerce.number().int().min(1).max(300).default(5),
    retries: z.coerce.number().int().min(1).max(20).default(3),
    startPeriod: z.coerce.number().int().min(0).max(600).default(60),
  })
  .superRefine((value, ctx) => {
    if (value.mode === "custom" && (!value.test || value.test.length === 0)) {
      ctx.addIssue({
        code: "custom",
        message: "test is required when healthcheck mode is custom",
        path: ["test"],
      });
    }
  });

export type HealthcheckConfig = z.output<typeof healthcheckConfigSchema>;

export const DEFAULT_HEALTHCHECK: HealthcheckConfig = {
  mode: "auto",
  interval: 30,
  timeout: 5,
  retries: 3,
  startPeriod: 60,
};

export interface DockerHealthcheckOutput {
  Test: string[];
  Interval?: number;
  Timeout?: number;
  Retries?: number;
  StartPeriod?: number;
}

const AUTO_TEST =
  'curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${SERVER_PORT:-19132}/v1/join" || mc-monitor status-bedrock --host 127.0.0.1 --port "${SERVER_PORT:-19132}"';

export function buildDockerHealthcheck(config: HealthcheckConfig): DockerHealthcheckOutput {
  if (config.mode === "disabled") return { Test: ["NONE"] };
  return {
    Test: config.mode === "custom" ? (config.test ?? []) : ["CMD-SHELL", AUTO_TEST],
    Interval: config.interval * 1e9,
    Timeout: config.timeout * 1e9,
    Retries: config.retries,
    StartPeriod: config.startPeriod * 1e9,
  };
}
