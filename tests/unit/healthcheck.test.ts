import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_HEALTHCHECK,
  buildDockerHealthcheck,
  healthcheckConfigSchema,
} from "../../src/server/bedrock/healthcheck.ts";

describe("healthcheck builder", () => {
  it("builds the auto healthcheck with nanosecond conversions", () => {
    const healthcheck = buildDockerHealthcheck(DEFAULT_HEALTHCHECK);
    expect(healthcheck.Test?.[0]).toBe("CMD-SHELL");
    expect(healthcheck.Test?.[1]).toContain("mc-monitor status-bedrock");
    expect(healthcheck.Interval).toBe(30e9);
    expect(healthcheck.Timeout).toBe(5e9);
    expect(healthcheck.Retries).toBe(3);
    expect(healthcheck.StartPeriod).toBe(60e9);
  });

  it("builds a custom healthcheck", () => {
    const config = healthcheckConfigSchema.parse({
      mode: "custom",
      test: ["CMD", "mc-monitor", "status-bedrock"],
      interval: 10,
      timeout: 2,
      retries: 5,
      startPeriod: 20,
    });
    expect(buildDockerHealthcheck(config)).toEqual({
      Test: ["CMD", "mc-monitor", "status-bedrock"],
      Interval: 10e9,
      Timeout: 2e9,
      Retries: 5,
      StartPeriod: 20e9,
    });
  });

  it("builds a disabled healthcheck and validates custom test presence", () => {
    expect(buildDockerHealthcheck(healthcheckConfigSchema.parse({ mode: "disabled" }))).toEqual({
      Test: ["NONE"],
    });
    expect(healthcheckConfigSchema.safeParse({ mode: "custom" }).success).toBe(false);
  });
});
