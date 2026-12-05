import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { EVAL_CACHE_ATTESTATION_FILE } from "@agboss/core/internal";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";

/**
 * `agboss eval prune-cache [--max-age <duration>] [--max-size <mb>] [--replay-cache <dir>] [--json]` (#863): the flat,
 * one-level cleanup of the derived caches — the verdicts of `.agboss/eval-cache/` and, when named, a replay cache's
 * directory. At $0, no application and no key. It removes regular files directly in the folder, never follows a link and
 * never goes below the folder: what it removes is derived and is made again.
 */

const COMMAND = "eval prune-cache";
const DEFAULT_MAX_AGE = "7d";
const UNITS: Readonly<Record<string, number>> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** A duration as `30m`, `24h`, `7d`, `2w`, in milliseconds. */
function durationOf(given: string): number {
  const found = /^(\d+)([mhdw])$/u.exec(given);
  if (found === null)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --max-age needs a duration (30m, 24h, 7d, 2w), got "${given}"`,
    );
  return Number(found[1]) * (UNITS[found[2] ?? "d"] ?? 0);
}

/** `--max-size <mb>`: a whole number of megabytes from 1. */
function sizeOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const mb = Number(given);
  if (!Number.isInteger(mb) || mb < 1)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --max-size needs a whole number of megabytes from 1, got "${given}"`,
    );
  return mb * 1_048_576;
}

/** The project the command runs in: the nearest folder with a `package.json` from the working directory, else it. */
function projectRootOf(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

const refusal = (dir: string, why: string): CliError =>
  new CliError(
    "usage",
    "eval.prune-cache-link",
    `refusing to prune ${dir}: ${why}; nothing was removed`,
    { hint: "replace the link with a real folder, or name another --replay-cache" },
  );

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * The folder as it really is, or a refusal (security): a link in the folder's own name or in any parent up to the
 * project root (a link committed in a repository would point the cleanup anywhere), or a real path that leaves the
 * project root, is refused. A folder that is not there is nothing to prune (`undefined`). A folder outside the project
 * (`--replay-cache`) must itself be no link.
 */
function checkedFolder(dir: string, root: string): string | undefined {
  if (!existsSync(dir) && !isLink(dir)) return undefined;
  const inside = relative(root, dir) !== "" && !relative(root, dir).startsWith("..");
  const linked = (inside ? foldersFrom(dir, root) : [dir]).find(isLink);
  if (linked !== undefined) throw refusal(dir, `${linked} is a symbolic link`);
  const real = realpathSync(dir);
  if (inside && !real.startsWith(realpathSync(root) + sep))
    throw refusal(dir, "its real path is outside the project");
  return real;
}

/** `dir` and each folder above it, up to (not including) the project root. */
function foldersFrom(dir: string, root: string): readonly string[] {
  const chain = [dir];
  for (let up = dirname(dir); up !== root && up !== dirname(up); up = dirname(up)) chain.push(up);
  return chain;
}

interface CacheFile {
  readonly path: string;
  readonly bytes: number;
  readonly modifiedAt: number;
}

/**
 * The regular files directly in `dir`, oldest first; a link, a folder or a file that vanished is not one, and neither is
 * the cache's attestation (#863 part C): it is not an entry, it outlives the files it lists — a pruned one is a file the
 * attestation lists and the folder no longer has, which is a miss — and only the protected gate writes it.
 */
function filesOf(dir: string): readonly CacheFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name !== EVAL_CACHE_ATTESTATION_FILE)
    .flatMap((name): CacheFile[] => {
      const path = join(dir, name);
      try {
        const stat = lstatSync(path);
        return stat.isFile() ? [{ path, bytes: stat.size, modifiedAt: stat.mtimeMs }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.modifiedAt - b.modifiedAt || (a.path < b.path ? -1 : 1));
}

/** What goes from one folder: what is older than `maxAge`, then the oldest of the rest until it fits `maxBytes`. */
export function doomedOf(
  files: readonly CacheFile[],
  limits: {
    readonly now: number;
    readonly maxAgeMs: number;
    readonly maxBytes?: number | undefined;
  },
): readonly CacheFile[] {
  const old = files.filter((one) => limits.now - one.modifiedAt > limits.maxAgeMs);
  const kept = files.filter((one) => !old.includes(one));
  let total = kept.reduce((sum, one) => sum + one.bytes, 0);
  const over: CacheFile[] = [];
  for (const one of kept) {
    if (limits.maxBytes === undefined || total <= limits.maxBytes) break;
    over.push(one);
    total -= one.bytes;
  }
  return [...old, ...over];
}

interface Pruned {
  readonly removed: readonly string[];
  readonly freedBytes: number;
  readonly kept: number;
}

/** Unlinks what is doomed in one checked folder, each file only while its folder is still the checked one. */
function pruneFolder(dir: string, folder: string, limits: Parameters<typeof doomedOf>[1]): Pruned {
  const files = filesOf(dir);
  const doomed = new Set(doomedOf(files, limits).map((one) => one.path));
  const removed: string[] = [];
  let freedBytes = 0;
  let kept = 0;
  for (const one of files) {
    if (!doomed.has(one.path)) {
      kept += 1;
      continue;
    }
    try {
      // a folder swapped for a link since the check: nothing goes
      if (realpathSync(dirname(one.path)) !== folder)
        throw refusal(dir, "its folder changed while pruning");
      unlinkSync(one.path);
      removed.push(one.path);
      freedBytes += one.bytes;
    } catch (error) {
      if (error instanceof CliError) throw error;
      // a file another process removed first is gone all the same
      kept += 1;
    }
  }
  return { removed, freedBytes, kept };
}

/** `agboss eval prune-cache`. */
export function evalPruneCacheCommand(context: CommandContext): CommandOutcome {
  const maxAgeMs = durationOf(textOption(context.values, "max-age") ?? DEFAULT_MAX_AGE);
  const maxBytes = sizeOf(textOption(context.values, "max-size"));
  const replay = textOption(context.values, "replay-cache");
  const cwd = context.io.cwd;
  const root = projectRootOf(cwd);
  const dirs = [
    join(root, ".agboss", "eval-cache"),
    ...(replay === undefined ? [] : [isAbsolute(replay) ? replay : resolve(cwd, replay)]),
  ];
  const checked = dirs.map((dir) => ({ dir, folder: checkedFolder(dir, root) }));
  const limits = { now: Date.now(), maxAgeMs, maxBytes };
  const files: string[] = [];
  let freedBytes = 0;
  let keptFiles = 0;
  for (const { dir, folder } of checked) {
    if (folder === undefined) continue;
    const done = pruneFolder(dir, folder, limits);
    files.push(...done.removed);
    freedBytes += done.freedBytes;
    keptFiles += done.kept;
  }
  context.say(
    `pruned ${String(files.length)} cache files (${String(freedBytes)} bytes), ${String(keptFiles)} kept`,
  );
  return { result: { removed: files.length, freedBytes, kept: keptFiles, dirs, files } };
}
