import { isIPv4 } from "node:net";

function keyOf(line: string): string | undefined {
  const trimmed = line.trimStart();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  const equals = line.indexOf("=");
  if (equals < 0) return undefined;
  return line.slice(0, equals).trim();
}

function splitLines(content: string): { lines: string[]; trailingNewline: boolean } {
  if (!content) return { lines: [], trailingNewline: false };
  const trailingNewline = /(?:\r?\n)$/.test(content);
  const lines = content.split(/\r?\n/);
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

function joinLines(lines: string[], eol: string, trailingNewline: boolean): string {
  return lines.join(eol) + (trailingNewline ? eol : "");
}

export function parseServerProperties(content: string): Record<string, string> {
  const properties: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const key = keyOf(line);
    if (!key) continue;
    properties[key] = line.slice(line.indexOf("=") + 1).trim();
  }
  return properties;
}

export function updateServerProperties(
  content: string,
  options: {
    set?: Record<string, string>;
    udpPorts?: { start: number; count?: number; publicIp?: string };
    defaultTransport?: "nethernet" | "raknet";
  },
): string {
  const publicIp = options.udpPorts?.publicIp ?? "";
  if (publicIp && !isIPv4(publicIp)) {
    throw new Error(`Invalid public IPv4 address: ${publicIp}`);
  }
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const { lines: originalLines, trailingNewline } = splitLines(content);
  let lines = [...originalLines];

  if (options.udpPorts) {
    const udpPorts = options.udpPorts;
    const count = udpPorts.count ?? 16;
    const firstIndex = lines.findIndex((line) => keyOf(line) === "server-udp-ports");
    lines = lines.filter((line) => keyOf(line) !== "server-udp-ports");
    const generated = Array.from({ length: count }, (_value, index) => {
      const port = udpPorts.start + index;
      return `server-udp-ports=${publicIp ? `${publicIp}:` : ""}${port}:${port}`;
    });
    const insertIndex = firstIndex >= 0 ? firstIndex : lines.length;
    lines.splice(insertIndex, 0, ...generated);
  }

  const appendKeys: string[] = [];
  const appendLines: string[] = [];
  for (const [key, value] of Object.entries(options.set ?? {})) {
    const index = lines.findIndex((line) => keyOf(line) === key);
    if (index >= 0) {
      lines[index] = `${key}=${value}`;
    } else if (!appendKeys.includes(key)) {
      appendKeys.push(key);
      appendLines.push(`${key}=${value}`);
    }
  }

  if (options.defaultTransport && options.set?.transport === undefined) {
    const hasTransport =
      lines.some((line) => keyOf(line) === "transport") || appendKeys.includes("transport");
    if (!hasTransport) appendLines.push(`transport=${options.defaultTransport}`);
  }

  lines.push(...appendLines);
  return joinLines(lines, eol, trailingNewline || originalLines.length === 0);
}
