import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import zlib from "node:zlib";
import { createZipToFile, extractZipSafely } from "../../src/server/files/archive.ts";
import { resolveSafePath, sanitizeFilename } from "../../src/server/files/sandbox.ts";

const root = mkdtempSync(path.join(tmpdir(), "mbsm-sandbox-root-"));
const outside = mkdtempSync(path.join(tmpdir(), "mbsm-sandbox-outside-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function crc32Unsigned(buffer: Buffer): number {
  return Number(zlib.crc32(buffer));
}

function rawZip(entries: Array<{ name: string; body?: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const body = entry.body ?? Buffer.from("x");
    const crc = crc32Unsigned(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralStart = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

async function makeZip(entries: Array<{ name: string; body?: Buffer }>): Promise<string> {
  const zipPath = path.join(outside, `archive-${Math.random()}.zip`);
  writeFileSync(zipPath, rawZip(entries));
  return zipPath;
}

describe("resolveSafePath", () => {
  it("accepts ordinary nested paths and rejects traversal, absolute, drive, UNC, and null paths", async () => {
    await expect(resolveSafePath(root, "worlds/test/level.dat")).resolves.toBe(
      path.join(await resolveSafePath(root), "worlds/test/level.dat"),
    );
    for (const input of [
      "../evil",
      "nested/../../evil",
      "/etc/passwd",
      "C:\\foo",
      "\\\\host\\share",
      "bad\0path",
    ]) {
      await expect(resolveSafePath(root, input)).rejects.toMatchObject({ code: "INVALID_PATH" });
    }
  });

  it("rejects file, directory, and dangling symlinks escaping root", async () => {
    writeFileSync(path.join(outside, "secret.txt"), "secret");
    mkdirSync(path.join(root, "links"), { recursive: true });
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "file-link"));
    symlinkSync(outside, path.join(root, "links", "dir-link"));
    symlinkSync(path.join(outside, "missing"), path.join(root, "dangling-link"));
    for (const input of ["file-link", "links/dir-link/evil", "dangling-link"]) {
      await expect(resolveSafePath(root, input)).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
    }
  });

  it("accepts a legitimate symlink staying inside root and enforces allowRoot false", async () => {
    mkdirSync(path.join(root, "real"), { recursive: true });
    writeFileSync(path.join(root, "real", "ok.txt"), "ok");
    symlinkSync(path.join(root, "real", "ok.txt"), path.join(root, "inside-link"));
    const canonicalRoot = await import("node:fs/promises").then((fs) => fs.realpath(root));
    await expect(resolveSafePath(root, "inside-link")).resolves.toBe(
      path.join(canonicalRoot, "inside-link"),
    );
    await expect(resolveSafePath(root, "", { allowRoot: false })).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });

  it("sanitizes filenames", () => {
    expect(sanitizeFilename("world.zip")).toBe("world.zip");
    expect(() => sanitizeFilename("../")).toThrow();
    expect(() => sanitizeFilename("")).toThrow();
  });
});

it("skips symlinks escaping a zipped directory while keeping regular files", async () => {
  mkdirSync(path.join(root, "zip-input"), { recursive: true });
  writeFileSync(path.join(root, "zip-input", "ok.txt"), "ok");
  writeFileSync(path.join(outside, "outside.txt"), "outside");
  symlinkSync(path.join(outside, "outside.txt"), path.join(root, "zip-input", "escape.txt"));
  const destZip = path.join(outside, `safe-${Math.random()}.zip`);
  const result = await createZipToFile({
    sourceDir: root,
    relativePaths: ["zip-input"],
    destZipPath: destZip,
  });
  expect(result.fileCount).toBe(1);
});

describe("extractZipSafely", () => {
  it("rejects zip-slip entries without writing outside the destination", async () => {
    const zipPath = await makeZip([{ name: "../../evil.txt" }, { name: "/etc/evil" }]);
    const dest = mkdtempSync(path.join(tmpdir(), "mbsm-extract-"));
    await expect(extractZipSafely({ zipPath, destDir: dest })).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    expect(existsSync(path.join(outside, "evil.txt"))).toBe(false);
    rmSync(dest, { recursive: true, force: true });
  });

  it("enforces the streamed extraction byte limit", async () => {
    const zipPath = await makeZip([{ name: "big.txt", body: Buffer.alloc(1024, 97) }]);
    const dest = mkdtempSync(path.join(tmpdir(), "mbsm-extract-limit-"));
    await expect(
      extractZipSafely({ zipPath, destDir: dest, maxTotalBytes: 100 }),
    ).rejects.toMatchObject({ code: "ARCHIVE_TOO_LARGE", status: 413 });
    rmSync(dest, { recursive: true, force: true });
  });
});
