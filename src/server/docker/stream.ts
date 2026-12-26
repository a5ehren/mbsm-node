import { Transform, type TransformCallback } from "node:stream";

export interface DockerLogChunk {
  stream: "stdout" | "stderr";
  text: string;
}

export class DockerStreamDemuxer extends Transform {
  private buffered = Buffer.alloc(0);

  constructor() {
    super({ readableObjectMode: true });
  }

  override _transform(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    try {
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === "string"
          ? Buffer.from(chunk)
          : Buffer.from(chunk as Uint8Array);
      this.buffered = Buffer.concat([this.buffered, bytes]);
      this.consumeFrames();
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    if (this.buffered.length > 0) {
      callback(new Error("Truncated Docker multiplexed stream"));
      return;
    }
    callback();
  }

  private consumeFrames(): void {
    while (this.buffered.length >= 8) {
      const streamType = this.buffered[0];
      const size = this.buffered.readUInt32BE(4);
      if (this.buffered.length < 8 + size) return;
      if (streamType !== 1 && streamType !== 2) {
        throw new Error(`Unsupported Docker stream type ${streamType ?? "unknown"}`);
      }
      if (size > 0) {
        this.push({
          stream: streamType === 1 ? "stdout" : "stderr",
          text: this.buffered.subarray(8, 8 + size).toString("utf8"),
        } satisfies DockerLogChunk);
      }
      this.buffered = this.buffered.subarray(8 + size);
    }
  }
}

export function demuxDockerBuffer(buffer: Buffer): DockerLogChunk[] {
  const chunks: DockerLogChunk[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset];
    const size = buffer.readUInt32BE(offset + 4);
    if (streamType !== 1 && streamType !== 2) {
      throw new Error(`Unsupported Docker stream type ${streamType ?? "unknown"}`);
    }
    if (offset + 8 + size > buffer.length) {
      throw new Error("Truncated Docker multiplexed frame");
    }
    if (size > 0) {
      chunks.push({
        stream: streamType === 1 ? "stdout" : "stderr",
        text: buffer.subarray(offset + 8, offset + 8 + size).toString("utf8"),
      });
    }
    offset += 8 + size;
  }
  if (offset !== buffer.length) {
    throw new Error("Truncated Docker multiplexed stream");
  }
  return chunks;
}
