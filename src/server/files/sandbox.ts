import { lstat, realpath, readlink } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "../errors.ts";

function invalidPath(message = "Path escapes the server data directory"): never {
  throw new HttpError(400, "INVALID_PATH", message);
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function isStrictlyInside(root: string, candidate: string): boolean {
  return candidate.startsWith(root + path.sep);
}

async function canonicalizePotentiallyMissing(candidate: string, depth = 0): Promise<string> {
  if (depth > 20) throw new HttpError(400, "SYMLINK_ESCAPE", "Symlink chain is too deep");
  const missing: string[] = [];
  let existing = candidate;
  for (;;) {
    try {
      await lstat(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) break;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  try {
    const realExisting = await realpath(existing);
    return path.join(realExisting, ...missing);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const stat = await lstat(existing);
    if (!stat.isSymbolicLink()) throw error;
    const canonicalParent = await canonicalizePotentiallyMissing(path.dirname(existing), depth + 1);
    const linked = path.resolve(canonicalParent, await readlink(existing));
    return canonicalizePotentiallyMissing(path.join(linked, ...missing), depth + 1);
  }
}

export async function resolveSafePath(
  rootDir: string,
  userRelPath = "",
  options: { allowRoot?: boolean } = {},
): Promise<string> {
  const raw = userRelPath.replaceAll("\\", "/");
  if (
    raw.includes("\0") ||
    /^[A-Za-z]:/.test(raw) ||
    raw.startsWith("//") ||
    raw.startsWith("/") ||
    path.isAbsolute(raw)
  ) {
    invalidPath();
  }
  const canonicalRoot = await realpath(rootDir);
  const target = path.resolve(canonicalRoot, `.${path.sep}${raw}`);
  if (!isInside(canonicalRoot, target)) invalidPath();

  let nearestExisting = target;
  for (;;) {
    try {
      await lstat(nearestExisting);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(nearestExisting);
      if (parent === nearestExisting || !isInside(canonicalRoot, parent)) break;
      nearestExisting = parent;
      if (nearestExisting === canonicalRoot) break;
    }
  }
  let nearestReal = nearestExisting;
  try {
    nearestReal = await realpath(nearestExisting);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    nearestReal = await canonicalizePotentiallyMissing(nearestExisting);
  }
  if (!isInside(canonicalRoot, nearestReal)) {
    throw new HttpError(
      400,
      "SYMLINK_ESCAPE",
      "Path contains a symlink escaping the data directory",
    );
  }

  const relative = path.relative(canonicalRoot, target);
  if (relative) {
    let current = canonicalRoot;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      let stat;
      try {
        stat = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
      if (!stat.isSymbolicLink()) continue;
      const parentReal = await realpath(path.dirname(current));
      const linkTarget = path.resolve(parentReal, await readlink(current));
      const canonicalLinkTarget = await canonicalizePotentiallyMissing(linkTarget);
      if (!isStrictlyInside(canonicalRoot, canonicalLinkTarget)) {
        throw new HttpError(400, "SYMLINK_ESCAPE", "Symlink escapes the data directory");
      }
      try {
        const resolvedLink = await realpath(current);
        if (!isStrictlyInside(canonicalRoot, resolvedLink)) {
          throw new HttpError(400, "SYMLINK_ESCAPE", "Symlink escapes the data directory");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (options.allowRoot === false && target === canonicalRoot) {
    invalidPath("Root directory cannot be targeted");
  }
  return target;
}

export function sanitizeFilename(name: string): string {
  const sanitized = name.replaceAll("/", "").replaceAll("\\", "");
  if (!sanitized || sanitized === "." || sanitized === ".." || sanitized.includes("\0")) {
    throw new HttpError(400, "INVALID_FILENAME", "Filename is invalid");
  }
  return sanitized;
}
