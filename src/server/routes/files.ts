import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { ServerLifecycleService } from "../docker/lifecycle.ts";
import { HttpError, zodErrorHook } from "../errors.ts";
import { createZipToFile, extractZipSafely } from "../files/archive.ts";
import { resolveSafePath, sanitizeFilename } from "../files/sandbox.ts";
import { parseStreamingUpload } from "../files/upload.ts";

const contentSchema = z.object({ path: z.string(), content: z.string() });
const folderSchema = z.object({ path: z.string().min(1) });
const renameSchema = z.object({ from: z.string(), to: z.string() });
const zipSchema = z.object({ paths: z.array(z.string()).min(1), destination: z.string().min(1) });
const unzipSchema = z.object({ path: z.string().min(1), destination: z.string().optional() });

function relativeName(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}

export function createFileRoutes(lifecycle: ServerLifecycleService, config: AppConfig) {
  async function serverDir(id: string): Promise<string> {
    const directory = lifecycle.getServerDataDir(id);
    await mkdir(directory, { recursive: true });
    return directory;
  }

  async function resolve(
    c: { req: { param: (key: string) => string; query: (key: string) => string | undefined } },
    allowRoot = true,
  ) {
    const root = await serverDir(c.req.param("id"));
    const target = await resolveSafePath(root, c.req.query("path") ?? "", { allowRoot });
    return { root, target };
  }

  async function statExisting(target: string) {
    try {
      return await stat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError(404, "FILE_NOT_FOUND", "File was not found");
      }
      throw error;
    }
  }

  return new Hono()
    .get("/servers/:id/files", async (c) => {
      const { root, target } = await resolve(c);
      const targetStat = await statExisting(target);
      if (!targetStat.isDirectory()) {
        throw new HttpError(400, "NOT_A_DIRECTORY", "Path is not a directory");
      }
      const entries = [];
      for (const dirent of await readdir(target, { withFileTypes: true })) {
        const absolute = path.join(target, dirent.name);
        const entryStat = await lstat(absolute).catch(() => undefined);
        entries.push({
          name: dirent.name,
          path: relativeName(root, absolute),
          type: dirent.isDirectory() ? "directory" : dirent.isFile() ? "file" : "other",
          size: entryStat?.size ?? 0,
          modifiedAt: Math.floor(entryStat?.mtimeMs ?? 0),
        });
      }
      return c.json({ path: c.req.query("path") ?? "", entries });
    })
    .get("/servers/:id/files/content", async (c) => {
      const { target } = await resolve(c, false);
      const fileStat = await statExisting(target);
      if (!fileStat.isFile()) {
        throw new HttpError(400, "NOT_A_FILE", "Path is not a file");
      }
      if (fileStat.size > 5 * 1024 * 1024) {
        return c.json(
          { error: "File is too large for inline editing", code: "FILE_TOO_LARGE" },
          413,
        );
      }
      const content = await readFile(target, "utf8");
      return c.json({ path: c.req.query("path") ?? "", content, size: fileStat.size });
    })
    .put(
      "/servers/:id/files/content",
      zValidator("json", contentSchema, zodErrorHook),
      async (c) => {
        const { path: filePath, content } = c.req.valid("json");
        return lifecycle.withServerLock(c.req.param("id"), async () => {
          const root = await serverDir(c.req.param("id"));
          const target = await resolveSafePath(root, filePath, { allowRoot: false });
          await mkdir(path.dirname(target), { recursive: true });
          const temp = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
          await writeFile(temp, content, "utf8");
          await rename(temp, target);
          return c.json({ path: filePath, size: Buffer.byteLength(content) });
        });
      },
    )
    .get("/servers/:id/files/download", async (c) => {
      const { target } = await resolve(c, false);
      const fileStat = await statExisting(target);
      if (!fileStat.isFile()) {
        throw new HttpError(400, "NOT_A_FILE", "Path is not a file");
      }
      c.header("content-type", "application/octet-stream");
      c.header("content-length", String(fileStat.size));
      c.header(
        "content-disposition",
        `attachment; filename="${path.basename(target).replaceAll(/["\r\n]/g, "")}"`,
      );
      return c.body(Readable.toWeb(createReadStream(target)) as ReadableStream);
    })
    .post("/servers/:id/files/upload", async (c) => {
      return lifecycle.withServerLock(c.req.param("id"), async () => {
        const root = await serverDir(c.req.param("id"));
        const targetDir = await resolveSafePath(root, c.req.query("path") ?? "");
        await mkdir(targetDir, { recursive: true });
        const parsed = await parseStreamingUpload(c, {
          tmpDir: path.join(config.dataDir, ".tmp"),
          maxBytes: config.maxUploadMb * 1024 * 1024,
        });
        try {
          const saved = [];
          for (const file of parsed.files) {
            const filename = sanitizeFilename(file.filename);
            const destination = await resolveSafePath(targetDir, filename, { allowRoot: false });
            try {
              await rename(file.tempPath, destination);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
              await copyFile(file.tempPath, destination);
              await unlink(file.tempPath);
            }
            saved.push({ filename, size: file.size, path: relativeName(root, destination) });
          }
          return c.json({ files: saved }, 201);
        } finally {
          await parsed.cleanup();
        }
      });
    })
    .post(
      "/servers/:id/files/folder",
      zValidator("json", folderSchema, zodErrorHook),
      async (c) => {
        return lifecycle.withServerLock(c.req.param("id"), async () => {
          const root = await serverDir(c.req.param("id"));
          const target = await resolveSafePath(root, c.req.valid("json").path, {
            allowRoot: false,
          });
          await mkdir(target, { recursive: true });
          return c.json({ created: true }, 201);
        });
      },
    )
    .post(
      "/servers/:id/files/rename",
      zValidator("json", renameSchema, zodErrorHook),
      async (c) => {
        return lifecycle.withServerLock(c.req.param("id"), async () => {
          const root = await serverDir(c.req.param("id"));
          const input = c.req.valid("json");
          const from = await resolveSafePath(root, input.from, { allowRoot: false });
          const to = await resolveSafePath(root, input.to, { allowRoot: false });
          await statExisting(from);
          await mkdir(path.dirname(to), { recursive: true });
          await rename(from, to);
          return c.json({ renamed: true });
        });
      },
    )
    .post("/servers/:id/files/zip", zValidator("json", zipSchema, zodErrorHook), async (c) => {
      return lifecycle.withServerLock(c.req.param("id"), async () => {
        const root = await serverDir(c.req.param("id"));
        const input = c.req.valid("json");
        const destination = await resolveSafePath(root, input.destination, { allowRoot: false });
        const result = await createZipToFile({
          sourceDir: root,
          relativePaths: input.paths,
          destZipPath: destination,
        });
        return c.json(result, 201);
      });
    })
    .post("/servers/:id/files/unzip", zValidator("json", unzipSchema, zodErrorHook), async (c) => {
      return lifecycle.withServerLock(c.req.param("id"), async () => {
        const root = await serverDir(c.req.param("id"));
        const input = c.req.valid("json");
        const zipPath = await resolveSafePath(root, input.path, { allowRoot: false });
        await statExisting(zipPath);
        const destination = await resolveSafePath(root, input.destination ?? "");
        await mkdir(destination, { recursive: true });
        return c.json(await extractZipSafely({ zipPath, destDir: destination }));
      });
    })
    .delete("/servers/:id/files", async (c) => {
      return lifecycle.withServerLock(c.req.param("id"), async () => {
        const { target } = await resolve(c, false);
        await rm(target, { recursive: true, force: true });
        return c.json({ deleted: true });
      });
    });
}
