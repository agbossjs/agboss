/**
 * #1485 (the twin of the core's `tests/docs/mutation-shard-coverage.test.ts`, #1356): every file of the CLI's `src/` is
 * mutated by a shard of `stryker-shards.mjs`, or is named in `NON_SHARDED_SRC` with the reason it is not — so a module
 * added to the CLI's trust-model code is a conscious decision of a shard, never a file no mutant reaches.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { NON_SHARDED_SRC } from "./non-sharded-src.js";

const pkg = new URL("../../", import.meta.url).pathname;

interface ShardsRead {
  readonly SHARDS: Record<
    string,
    { readonly configFile: string; readonly mutate: readonly string[] }
  >;
}

const { SHARDS }: ShardsRead = await import(pathToFileURL(join(pkg, "stryker-shards.mjs")).href);
const shardPatterns = Object.values(SHARDS).flatMap((shard) => shard.mutate);

/**
 * The claim a reason must not make — that a file is tested only by end-to-end runs. Any order of the words:
 * "only … end-to-end", "end-to-end … only | alone", "end-to-end … no unit shard", "no unit shard … end-to-end".
 */
const END_TO_END_ONLY =
  /\bonly\b[^;]*end-to-end|end-to-end[^;]*(?:\bonly\b|\balone\b|no unit shard)|no unit shard[^;]*end-to-end/iu;

const sourcesOf = (dir: string): string[] =>
  readdirSync(join(pkg, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourcesOf(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : [],
  );

/** A shard's pattern as a glob: a part of a file (`file:12-40`) is its file. */
const globOf = (pattern: string): string => pattern.replace(/:\d+-\d+$/, "");

/** Whether `patterns` (Stryker's `mutate`: globs, `!` leaves a file out) mutate `file`. */
const mutated = (file: string, patterns: readonly string[]): boolean =>
  patterns.some((pattern) => !pattern.startsWith("!") && matchesGlob(file, globOf(pattern))) &&
  !patterns.some((pattern) => pattern.startsWith("!") && matchesGlob(file, pattern.slice(1)));

/** Whether `entry` of `NON_SHARDED_SRC` names `file`: the file itself, or the directory it is in (`dir/**`). */
const names = (entry: string, file: string): boolean =>
  entry.endsWith("/**") ? file.startsWith(entry.slice(0, -2)) : file === entry;

const reviewedAs = (file: string): string[] =>
  Object.keys(NON_SHARDED_SRC).filter((entry) => names(entry, file));

describe("#1485: the CLI's mutation shards cover src/", () => {
  const sources = sourcesOf("src");

  it("every file of src/ is mutated by a shard or reviewed as not", () => {
    const loose = sources.filter(
      (file) => !mutated(file, shardPatterns) && reviewedAs(file).length === 0,
    );

    expect(loose).toEqual([]);
  });

  it("a file named as not sharded exists, and no shard mutates it", () => {
    const stale = Object.keys(NON_SHARDED_SRC).filter(
      (entry) => !sources.some((file) => names(entry, file)),
    );
    const sharded = sources.filter(
      (file) => reviewedAs(file).length > 0 && mutated(file, shardPatterns),
    );

    expect({ stale, sharded }).toEqual({ stale: [], sharded: [] });
  });

  it("every pattern of a shard matches a file", () => {
    const empty = shardPatterns
      .filter((pattern) => !pattern.startsWith("!"))
      .filter((pattern) => !sources.some((file) => matchesGlob(file, globOf(pattern))));

    expect(empty).toEqual([]);
  });

  it("every shard has a vitest config that exists, and a timeout entry of `cli-<shard>`", async () => {
    const { TIMEOUTS_MS }: { TIMEOUTS_MS: Record<string, number> } = await import(
      pathToFileURL(join(pkg, "../../scripts/stryker-timeouts-ms.mjs")).href
    );
    const missing = Object.entries(SHARDS).flatMap(([name, shard]) => [
      ...(existsSync(join(pkg, shard.configFile)) ? [] : [`${name}: ${shard.configFile}`]),
      ...(TIMEOUTS_MS[`cli-${name}`] === undefined ? [`${name}: no timeout entry`] : []),
    ]);

    expect(missing).toEqual([]);
  });

  it("a reason that says a file is covered names tests that exist", () => {
    const named = Object.entries(NON_SHARDED_SRC).flatMap(([entry, reason]) =>
      [...reason.matchAll(/\btests\/[\w./-]+\.test\.ts\b/gu)].map(([test]) => ({ entry, test })),
    );
    const missing = named.filter(({ test }) => !existsSync(join(pkg, test)));
    const claims = Object.entries(NON_SHARDED_SRC).filter(
      ([, reason]) =>
        /\bcovered by\b/u.test(reason) && !/\btests\/[\w./-]+\.test\.ts\b/u.test(reason),
    );

    expect({ missing, claims: claims.map(([entry]) => entry) }).toEqual({
      missing: [],
      claims: [],
    });
  });

  it("no reason says a file is tested only by end-to-end runs", () => {
    const bare = Object.entries(NON_SHARDED_SRC).filter(([, reason]) =>
      END_TO_END_ONLY.test(reason),
    );

    expect(bare.map(([entry]) => entry)).toEqual([]);
  });

  it("every reason says something, in one line", () => {
    const bad = Object.entries(NON_SHARDED_SRC).filter(
      ([, reason]) => reason.trim().length < 10 || reason.includes("\n"),
    );

    expect(bad).toEqual([]);
  });
});

describe("#1485: the readers", () => {
  it("an entry of the reviewed set is a file or a directory, nothing wider", () => {
    expect(names("src/a/x.ts", "src/a/x.ts")).toBe(true);
    expect(names("src/a/x.ts", "src/a/xy.ts")).toBe(false);
    expect(names("src/a/**", "src/a/b/c.ts")).toBe(true);
    expect(names("src/a/**", "src/ab/c.ts")).toBe(false);
  });

  it("a negated pattern and a range leave the file as the shard's config reads it", () => {
    const patterns = ["src/a/**/*.ts", "!src/a/x.ts", "src/b/y.ts:10-20"];

    expect(mutated("src/a/z.ts", patterns)).toBe(true);
    expect(mutated("src/a/x.ts", patterns)).toBe(false);
    expect(mutated("src/b/y.ts", patterns)).toBe(true);
    expect(mutated("src/b/other.ts", patterns)).toBe(false);
  });

  it('the claim is read as written: any order, any wording of "only"', () => {
    for (const claim of [
      "only the end-to-end runs test it, no unit shard",
      "tested only by the end-to-end runs",
      "the end-to-end runs alone test it: no unit shard",
    ])
      expect(END_TO_END_ONLY.test(claim), claim).toBe(true);
    expect(END_TO_END_ONLY.test("covered by tests/flow/x.test.ts and an end-to-end run")).toBe(
      false,
    );
  });
});
