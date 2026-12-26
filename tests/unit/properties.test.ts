import { describe, expect, it } from "vite-plus/test";
import {
  parseServerProperties,
  updateServerProperties,
} from "../../src/server/bedrock/properties.ts";

describe("server.properties updater", () => {
  it("round-trips comments, blank lines, ordering, and LF endings", () => {
    const content = "# comment\nserver-name=world\n\nlevel-type=DEFAULT\n";
    expect(updateServerProperties(content, {})).toBe(content);
    expect(parseServerProperties(content)).toEqual({
      "server-name": "world",
      "level-type": "DEFAULT",
    });
  });

  it("preserves CRLF endings", () => {
    const content = "# comment\r\nserver-name=world\r\n";
    const updated = updateServerProperties(content, { set: { difficulty: "hard" } });
    expect(updated).toBe("# comment\r\nserver-name=world\r\ndifficulty=hard\r\n");
  });

  it("replaces UDP lines in place with a public IPv4 prefix", () => {
    const content = "# before\nserver-udp-ports=old\nserver-udp-ports=old2\nserver-name=world\n";
    const updated = updateServerProperties(content, {
      udpPorts: { start: 20000, publicIp: "203.0.113.10" },
    });
    const lines = updated.split("\n");
    expect(lines[0]).toBe("# before");
    expect(lines[1]).toBe("server-udp-ports=203.0.113.10:20000:20000");
    expect(lines[16]).toBe("server-udp-ports=203.0.113.10:20015:20015");
    expect(lines[17]).toBe("server-name=world");
    expect(lines.filter((line) => line.startsWith("server-udp-ports="))).toHaveLength(16);
  });

  it("appends UDP lines without a public IP when absent", () => {
    const updated = updateServerProperties("server-name=world\n", {
      udpPorts: { start: 20032 },
    });
    expect(updated).toContain("server-udp-ports=20032:20032\n");
    expect(updated).toContain("server-udp-ports=20047:20047\n");
  });

  it("rejects non-IPv4 public addresses", () => {
    expect(() =>
      updateServerProperties("", { udpPorts: { start: 20000, publicIp: "999.1.1.1" } }),
    ).toThrow("Invalid public IPv4 address");
    expect(() =>
      updateServerProperties("", { udpPorts: { start: 20000, publicIp: "example.com" } }),
    ).toThrow("Invalid public IPv4 address");
  });

  it("preserves existing transport or appends the supplied default", () => {
    expect(updateServerProperties("transport=raknet\n", { defaultTransport: "nethernet" })).toBe(
      "transport=raknet\n",
    );
    expect(updateServerProperties("", { defaultTransport: "raknet" })).toBe("transport=raknet\n");
    expect(
      updateServerProperties("transport=raknet\n", {
        set: { transport: "nethernet" },
        defaultTransport: "raknet",
      }),
    ).toBe("transport=nethernet\n");
  });
});
