import { once } from "node:events";
import { describe, expect, it } from "vite-plus/test";
import {
  DockerStreamDemuxer,
  demuxDockerBuffer,
  type DockerLogChunk,
} from "../../src/server/docker/stream.ts";

function frame(type: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function demux(writes: Buffer[]): Promise<DockerLogChunk[]> {
  const demuxer = new DockerStreamDemuxer();
  const chunks: DockerLogChunk[] = [];
  demuxer.on("data", (chunk: DockerLogChunk) => chunks.push(chunk));
  const done = once(demuxer, "end");
  for (const write of writes) demuxer.write(write);
  demuxer.end();
  await done;
  return chunks;
}

describe("Docker stream demuxer", () => {
  const combined = Buffer.concat([frame(1, "hello "), frame(2, "error!"), frame(1, "world")]);

  it("demuxes a multi-frame buffer", async () => {
    expect(demuxDockerBuffer(combined)).toEqual([
      { stream: "stdout", text: "hello " },
      { stream: "stderr", text: "error!" },
      { stream: "stdout", text: "world" },
    ]);
    expect(await demux([combined])).toEqual(demuxDockerBuffer(combined));
  });

  it("handles one-byte writes, split headers, and split payloads", async () => {
    const writes = [...combined.subarray(0, 22)].map((byte) => Buffer.from([byte]));
    writes.push(combined.subarray(22));
    expect(await demux(writes)).toEqual(demuxDockerBuffer(combined));
  });

  it("handles interleaved stdout and stderr and zero-length frames", async () => {
    const zeroHeader = Buffer.alloc(8);
    zeroHeader[0] = 1;
    const input = Buffer.concat([frame(1, "out"), zeroHeader, frame(2, "err")]);
    expect(await demux([input])).toEqual([
      { stream: "stdout", text: "out" },
      { stream: "stderr", text: "err" },
    ]);
  });

  it("rejects truncated frames", async () => {
    const truncated = combined.subarray(0, combined.length - 1);
    expect(() => demuxDockerBuffer(truncated)).toThrow("Truncated Docker multiplexed frame");
    const demuxer = new DockerStreamDemuxer();
    const failure = once(demuxer, "error").then(([error]) => error);
    demuxer.end(truncated);
    expect((await failure).message).toContain("Truncated");
  });
});
