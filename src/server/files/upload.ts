import type { Context } from "hono";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";
import { HttpError } from "../errors.ts";

export interface UploadedFile {
  fieldName: string;
  filename: string;
  mimeType: string;
  tempPath: string;
  size: number;
}

export interface ParsedUpload {
  fields: Record<string, string>;
  files: UploadedFile[];
  cleanup(): Promise<void>;
}

class SharedByteLimiter extends Transform {
  private readonly shared: { bytes: number; maxBytes: number };
  private readonly file: UploadedFile;

  constructor(shared: { bytes: number; maxBytes: number }, file: UploadedFile) {
    super();
    this.shared = shared;
    this.file = file;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.shared.bytes += chunk.length;
    this.file.size += chunk.length;
    if (this.shared.bytes > this.shared.maxBytes) {
      callback(new HttpError(413, "UPLOAD_TOO_LARGE", "Upload exceeds the configured size limit"));
      return;
    }
    callback(undefined, chunk);
  }
}

export async function parseStreamingUpload(
  c: Context,
  options: { tmpDir: string; maxBytes: number; maxFiles?: number },
): Promise<ParsedUpload> {
  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new HttpError(400, "INVALID_CONTENT_TYPE", "Expected multipart/form-data");
  }
  await mkdir(options.tmpDir, { recursive: true });
  const fields: Record<string, string> = {};
  const files: UploadedFile[] = [];
  const shared = { bytes: 0, maxBytes: options.maxBytes };
  const filePipelines: Promise<void>[] = [];
  const maxFiles = options.maxFiles ?? 20;
  const busboy = Busboy({
    headers: { "content-type": contentType },
    limits: { files: maxFiles },
  });
  busboy.on("field", (name, value) => {
    fields[name] = value;
  });
  busboy.on("file", (fieldName, fileStream, info) => {
    const uploaded: UploadedFile = {
      fieldName,
      filename: info.filename ?? "upload",
      mimeType: info.mimeType,
      tempPath: path.join(options.tmpDir, `upload-${randomUUID()}`),
      size: 0,
    };
    files.push(uploaded);
    filePipelines.push(
      pipeline(
        fileStream,
        new SharedByteLimiter(shared, uploaded),
        createWriteStream(uploaded.tempPath),
      ).catch((error: unknown) => {
        busboy.destroy(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }),
    );
  });
  busboy.on("filesLimit", () => {
    busboy.destroy(new HttpError(413, "TOO_MANY_FILES", "Too many uploaded files"));
  });

  const cleanupFiles = async () => {
    await Promise.all(files.map((file) => rm(file.tempPath, { force: true })));
  };
  try {
    const incoming = c.env?.incoming as Readable | undefined;
    const source =
      incoming ?? (c.req.raw.body ? Readable.fromWeb(c.req.raw.body as never) : Readable.from([]));
    const finished = new Promise<void>((resolve, reject) => {
      busboy.once("close", resolve);
      busboy.once("error", reject);
    });
    await Promise.all([pipeline(source, busboy), finished]);
    await Promise.all(filePipelines);
  } catch (error) {
    busboy.destroy();
    await Promise.allSettled(filePipelines);
    await cleanupFiles();
    throw error;
  }
  return {
    fields,
    files,
    cleanup: cleanupFiles,
  };
}
