// What the mutation shards of packages/agboss/stryker.config.mjs are, as files (#1356, nightly root cause 2026-11-27):
// the files a shard mutates, the tests its vitest config runs, and which shards a change touches. Shared by
// check-mutation-reach.mjs (does a test of the shard reach each mutated file?) and mutation-changed.mjs (run only the
// shards a diff touches). No dependency: node's own glob. The shards are those of the core (packages/agboss/stryker.config.mjs)
// and of the CLI (packages/agboss-cli/stryker-shards.mjs, named `cli-<shard>` here and in CI).
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const ROOT = resolve(new URL("..", import.meta.url).pathname);
export const CORE = "packages/agboss";
export const CLI = "packages/agboss-cli";
export const PACKAGE = join(ROOT, CORE);

/** The packages that hold shards: where the shards are defined, the workspace `npm run test:mutation` runs in, a shard's name prefix. */
export const PACKAGES = [
  { dir: CORE, definition: "stryker.config.mjs", workspace: "@agboss/core", prefix: "" },
  { dir: CLI, definition: "stryker-shards.mjs", workspace: "@agboss/cli", prefix: "cli-" },
];

/**
 * The shards of every package, read from the tree at `root`: name -> { package, workspace, configFile, mutate, timeoutMs }.
 * A package whose definition the tree does not have (a base before the CLI's shards) has none.
 */
export async function readShards(root = ROOT) {
  const { TIMEOUTS_MS } = await import(
    pathToFileURL(join(root, "scripts/stryker-timeouts-ms.mjs")).href
  );
  const shards = {};
  // a shard job's MUTATION_SHARD (`cli-stream`) picks one shard in one package's Stryker config at import: the core's
  // config throws on a name it has not. Here every definition is read whole, so the variable is set aside meanwhile.
  const picked = process.env.MUTATION_SHARD;
  delete process.env.MUTATION_SHARD;
  try {
    await readDefinitions(root, TIMEOUTS_MS, shards);
  } finally {
    if (picked !== undefined) process.env.MUTATION_SHARD = picked;
  }
  return shards;
}

async function readDefinitions(root, TIMEOUTS_MS, shards) {
  for (const { dir, definition, workspace, prefix } of PACKAGES) {
    let defined;
    try {
      defined = await import(pathToFileURL(join(root, dir, definition)).href);
    } catch (error) {
      if (dir === CORE) throw error;
      continue;
    }
    for (const [name, shard] of Object.entries(defined.SHARDS))
      shards[`${prefix}${name}`] = {
        package: dir,
        workspace,
        configFile: shard.configFile,
        mutate: [...shard.mutate],
        timeoutMs: TIMEOUTS_MS[`${prefix}${name}`] ?? null,
      };
  }
}

/** The `include` list of a vitest mutation config of `pkg`: its string literals, comments left out. */
export function includeOf(configFile, root = ROOT, pkg = CORE) {
  const text = readFileSync(join(root, pkg, configFile), "utf8");
  const body = /\binclude:\s*\[([\s\S]*?)\]/.exec(text)?.[1];
  if (body === undefined) throw new Error(`${configFile}: no \`include: [ … ]\` list`);
  const code = body.replace(/\/\/[^\n]*/g, "");
  return [...code.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
}

const globOf = (pattern) => pattern.replace(/:\d+-\d+$/, "");

const rangeOf = (pattern) => {
  const found = /:(\d+)-(\d+)$/.exec(pattern);
  return found === null ? null : [Number(found[1]), Number(found[2])];
};

/** Whether `file` is one a `mutate` list of Stryker (globs; `!` leaves a file out; `file:from-to` a part) names. */
export function mutates(patterns, file) {
  return (
    patterns.some((p) => !p.startsWith("!") && matchesGlob(file, globOf(p))) &&
    !patterns.some((p) => p.startsWith("!") && matchesGlob(file, p.slice(1)))
  );
}

/** The files a shard mutates: file (relative to its package) -> its line ranges, or null for the whole file. */
export function mutatedFilesOf(shard, cwd = join(ROOT, shard.package)) {
  const positive = shard.mutate.filter((p) => !p.startsWith("!"));
  const files = new Map();
  for (const pattern of positive) {
    const range = rangeOf(pattern);
    for (const file of globSync(globOf(pattern), { cwd })) {
      if (!file.endsWith(".ts") || !mutates(shard.mutate, file)) continue;
      const before = files.get(file);
      if (range === null || before === null) files.set(file, null);
      else files.set(file, [...(before ?? []), range]);
    }
  }
  return files;
}

/** The test files a shard's vitest config runs (relative to its package). */
export function testsOfShard(shard, cwd = join(ROOT, shard.package), root = ROOT) {
  const include = includeOf(shard.configFile, root, shard.package);
  return [...new Set(include.flatMap((pattern) => globSync(pattern, { cwd })))].sort();
}

const git = (args) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }).trim();

/** The files a change touches, relative to the repo root: committed since `base`, uncommitted and untracked. */
export function changedFiles(base) {
  const since = git(["diff", "--name-only", base]).split("\n");
  const untracked = git(["ls-files", "--others", "--exclude-standard"]).split("\n");
  return [...new Set([...since, ...untracked])].filter((file) => file !== "");
}

/** Whether a changed file (relative to the shard's package) touches a shard: its mutated src, its tests, its config. */
function touches(file, shard, tests) {
  if (file === shard.configFile) return true;
  if (file.startsWith("src/")) return mutates(shard.mutate, file);
  return file.startsWith("tests/") && tests.some((pattern) => matchesGlob(file, pattern));
}

/**
 * The shards a change touches: one that mutates a changed `src` file, runs a changed or new test, uses a changed
 * vitest mutation config, or is defined differently at `base` (its `mutate` list, config file or timeout in
 * stryker.config.mjs / stryker-shards.mjs / stryker-ranges*.mjs / stryker-timeouts-ms.mjs). Everything else is untouched
 * and is not run.
 */
export async function affectedShards(base, files = changedFiles(base)) {
  const shards = await readShards();
  const old = await shardsAt(base);
  return Object.entries(shards)
    .filter(([name, shard]) => {
      const before = old?.[name];
      if (before === undefined || JSON.stringify(before) !== JSON.stringify(shard)) return true;
      const inPackage = files
        .filter((file) => file.startsWith(`${shard.package}/`))
        .map((file) => relative(shard.package, file));
      const tests = includeOf(shard.configFile, ROOT, shard.package);
      return (
        inPackage.some((file) => touches(file, shard, tests)) || oldIncludeDiffers(base, shard)
      );
    })
    .map(([name]) => name);
}

/** The shards as they stand at `base`: the definition files of the base tree, and src (the ranges read it), are exported to a temp folder. */
async function shardsAt(base) {
  const dir = mkdtempSync(join(tmpdir(), "mutation-base-"));
  try {
    for (const paths of [
      ["scripts", `${CORE}/stryker.config.mjs`, `${CORE}/src`],
      // a base before the CLI's shards has none of these: its CLI shards are then all new
      [`${CLI}/stryker-shards.mjs`, `${CLI}/src`],
    ]) {
      try {
        const archive = execFileSync("git", ["archive", base, ...paths], {
          cwd: ROOT,
          maxBuffer: 1 << 28,
          stdio: ["ignore", "pipe", "ignore"],
        });
        execFileSync("tar", ["-x", "-C", dir], { input: archive });
      } catch (error) {
        if (paths[0] === "scripts") throw error;
      }
    }
    return await readShards(dir);
  } catch {
    return undefined; // a base without the definition (an old base): every shard counts as changed
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether the include list of a shard's vitest config at `base` is not the one now (an edit of the config file is also a diff). */
function oldIncludeDiffers(base, shard) {
  try {
    const text = git(["show", `${base}:${shard.package}/${shard.configFile}`]);
    const body = /\binclude:\s*\[([\s\S]*?)\]/.exec(text)?.[1] ?? "";
    const before = [...body.replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    return (
      JSON.stringify(before) !== JSON.stringify(includeOf(shard.configFile, ROOT, shard.package))
    );
  } catch {
    return true;
  }
}
