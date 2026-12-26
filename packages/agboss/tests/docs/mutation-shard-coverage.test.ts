/**
 * #1356 (the twin of agbossjs/mongodb#94, postgres#129, redis#50): every file of `src/` is mutated by a
 * shard of `stryker.config.mjs`, or is named in `NON_SHARDED_SRC` with the reason it is not — so a module
 * added to a money path is a conscious decision of a shard, never a file no mutant reaches.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { runProcess } from "../helpers/process.js";
import { NON_SHARDED_SRC } from "./non-sharded-src.js";

const pkg = new URL("../../", import.meta.url).pathname;

/** What `stryker.config.mjs` and `stryker-ranges.mjs` build: each shard's `mutate` list, and the declarations left out of a file mutated whole but for them. */
interface ShardsRead {
  readonly shards: Record<string, readonly string[]>;
  readonly plumbing: Record<string, Record<string, string>>;
}

async function readShards(): Promise<ShardsRead> {
  const run = await runProcess(
    "node",
    [
      "--input-type=module",
      "-e",
      "const { SHARDS } = await import(process.argv[1]);" +
        "const { PLUMBING } = await import(process.argv[2]);" +
        "const shards = Object.fromEntries(Object.entries(SHARDS).map(([name, shard]) => [name, shard.mutate]));" +
        "console.log(JSON.stringify({ shards, plumbing: PLUMBING }));",
      join(pkg, "stryker.config.mjs"),
      join(pkg, "../../scripts/stryker-ranges-whole.mjs"),
    ],
    { cwd: pkg },
  );
  if (run.status !== 0) throw new Error(`stryker.config.mjs: ${run.stderr}`);
  return JSON.parse(run.stdout) as ShardsRead;
}

/**
 * #1390: the claim a reason must not make — that a file is tested only by end-to-end runs. Any order of the words:
 * "only … end-to-end", "end-to-end … only | alone", "end-to-end … no unit shard", "no unit shard … end-to-end".
 */
const END_TO_END_ONLY =
  /\bonly\b[^;]*end-to-end|end-to-end[^;]*(?:\bonly\b|\balone\b|no unit shard)|no unit shard[^;]*end-to-end/iu;

/** The shards are read once: the read starts a process. */
const shardsRead = readShards();
const shardLists = shardsRead.then(({ shards }) => Object.values(shards));
const shardPatterns = shardLists.then((lists) => lists.flat());

const sourcesOf = (dir: string): string[] =>
  readdirSync(join(pkg, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourcesOf(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : [],
  );

/** A shard's pattern as a glob: a part of a file (`file:12-40`, `stryker-ranges.mjs`) is its file. */
const globOf = (pattern: string): string => pattern.replace(/:\d+-\d+$/, "");

/** The directory a glob's matches are in: what it says before its first wildcard. */
const directoryOf = (glob: string): string =>
  glob.slice(0, glob.search(/[*?[\]{}()!]/u)).replace(/[^/]*$/u, "");

/** What `globs` match. `matchesGlob` builds its expression anew at every call: only a glob of the file's directory is asked. */
function matcherOf(globs: Iterable<string>): (file: string) => boolean {
  const all = [...new Set(globs)];
  const files = new Set(all.filter((glob) => !/[*?[\]{}()!]/u.test(glob)));
  const wild = all
    .filter((glob) => !files.has(glob))
    .map((glob) => [directoryOf(glob), glob] as const);
  return (file) =>
    files.has(file) ||
    wild.some(([directory, glob]) => file.startsWith(directory) && matchesGlob(file, glob));
}

/** Whether `patterns` (Stryker's `mutate`: globs, `!` leaves a file out) mutate a file. */
function mutatedBy(patterns: readonly string[]): (file: string) => boolean {
  const isIn = matcherOf(patterns.filter((pattern) => !pattern.startsWith("!")).map(globOf));
  const isOut = matcherOf(
    patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1)),
  );
  return (file) => isIn(file) && !isOut(file);
}

/** Whether any shard mutates a file: a negation applies only to the shard that lists it (#1356). */
function mutatedByShards(shards: readonly (readonly string[])[]): (file: string) => boolean {
  const matchers = shards.map(mutatedBy);
  return (file) => matchers.some((matches) => matches(file));
}

/** Whether `entry` of `NON_SHARDED_SRC` names `file`: the file itself, or the directory it is in (`dir/**`). */
const names = (entry: string, file: string): boolean =>
  entry.endsWith("/**") ? file.startsWith(entry.slice(0, -2)) : file === entry;

const reviewedAs = (file: string): string[] =>
  Object.keys(NON_SHARDED_SRC).filter((entry) => names(entry, file));

/**
 * `items` that `keep` holds, the event loop given back after each one (#1587): a loop that holds the fork's event loop 60 s makes
 * vitest's worker→main RPC (`onTaskUpdate`, 60 s, not configurable) time out with every test green.
 */
async function filterYielding<T>(items: readonly T[], keep: (item: T) => boolean): Promise<T[]> {
  const kept: T[] = [];
  for (const item of items) {
    if (keep(item)) kept.push(item);
    await nextTurn();
  }
  return kept;
}

describe("#1356: the mutation shards cover src/", { timeout: 120_000 }, () => {
  const sources = sourcesOf("src");

  it("every file of src/ is mutated by a shard or reviewed as not", async () => {
    const mutated = mutatedByShards(await shardLists);
    const loose = await filterYielding(
      sources,
      (file) => !mutated(file) && reviewedAs(file).length === 0,
    );

    expect(loose).toEqual([]);
  });

  it("a file named as not sharded exists, and no shard mutates it", async () => {
    const stale = Object.keys(NON_SHARDED_SRC).filter(
      (entry) => !sources.some((file) => names(entry, file)),
    );
    const mutated = mutatedByShards(await shardLists);
    const sharded = await filterYielding(
      sources,
      (file) => reviewedAs(file).length > 0 && mutated(file),
    );

    expect({ stale, sharded }).toEqual({ stale: [], sharded: [] });
  });

  it("every pattern of a shard matches a file", async () => {
    const globs = (await shardPatterns).filter((pattern) => !pattern.startsWith("!")).map(globOf);
    const empty = await filterYielding(
      [...new Set(globs)],
      (glob) => !sources.some(matcherOf([glob])),
    );

    expect(empty).toEqual([]);
  });

  it("a file mutated but for named declarations is mutated by ranges, in no shard whole, and says why each one left out is plumbing (#1366)", async () => {
    const { plumbing } = await shardsRead;
    const shards = await shardPatterns;
    const real = new Set(sources);
    const bad = Object.keys(plumbing).filter(
      (file) =>
        !real.has(file) ||
        !shards.some((pattern) => pattern.startsWith(`${file}:`)) ||
        shards.includes(file) ||
        reviewedAs(file).length > 0,
    );

    expect(bad).toEqual([]);
  });

  it("a declaration left out of a mutated file has a reason that says what it is not: money, a limit, a deadline, a step, a fence or a cancel (#1366)", async () => {
    const { plumbing } = await shardsRead;
    const bad = Object.entries(plumbing).flatMap(([file, left]) =>
      Object.entries(left)
        .filter(([, reason]) => reason.trim().length < 20 || reason.includes("\n"))
        .map(([name]) => `${file}: ${name}`),
    );

    expect(bad).toEqual([]);
  });

  it("a reason that says a file is covered names tests that exist (#1366)", () => {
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

  it('the claim is read as written: any order, any wording of "only" (#1390)', () => {
    for (const claim of [
      "only the end-to-end runs test it, no unit shard",
      "only end-to-end runs test it, no unit shard",
      "tested only by the end-to-end runs",
      "the end-to-end runs alone test it: no unit shard",
      "no unit shard, covered only by end-to-end runs",
    ])
      expect(END_TO_END_ONLY.test(claim), claim).toBe(true);
    expect(END_TO_END_ONLY.test("covered by tests/flow/x.test.ts and an end-to-end run")).toBe(
      false,
    );
  });

  it("no reason says a money, limit or deadline file is tested only by end-to-end runs (#1366)", () => {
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

/**
 * #1366 round 4: a rule on money or a limit must not hide in a file no mutant reaches. The money and limit codes are
 * `*.price-invalid`, `limits.*` and `budget*` of `RuleCode` (`src/graph/rule-codes.ts`). A file that holds one as a
 * string (it declares the rule or registers it) is mutated by a shard, never named in `NON_SHARDED_SRC`. The union
 * itself (`rule-codes.ts`) only lists names; the other files are read as text, a code written as a literal.
 */
const MONEY_CODE = /^(?:[a-z0-9-]+\.price-invalid|limits\..+|budget.*)$/;
const CODE_LIST = "src/graph/rule-codes.ts";

const moneyCodesIn = (source: string): string[] =>
  [...source.matchAll(/"([a-z0-9.-]+)"/g)]
    .map((match) => match[1] ?? "")
    .filter((code) => MONEY_CODE.test(code));

/** The money and limit codes a file writes as a literal, none when it is the union of the codes. */
const moneyRulesOf = (file: string, codes: readonly string[]): string[] =>
  file === CODE_LIST
    ? []
    : codes.filter((code) => readFileSync(join(pkg, file), "utf8").includes(`"${code}"`));

describe("#1366: a file not sharded holds no rule on money or a limit", () => {
  const sources = sourcesOf("src");
  const codes = moneyCodesIn(readFileSync(join(pkg, CODE_LIST), "utf8"));

  it("the codes read are the money and limit ones", () => {
    expect(codes).toContain("model.price-invalid");
    expect(codes).toContain("limits.timeout-invalid");
    // #1390: the codes of the time and token bounds (#1462) are limits too
    expect(codes).toEqual(
      expect.arrayContaining([
        "limits.timeout-required",
        "limits.max-tokens-required",
        "limits.reasoning-unbounded",
        "limits.max-model-calls-required",
      ]),
    );
    expect(codes).toContain("budget.not-a-budget");
    expect(codes).not.toContain("name.kind-suffix");
  });

  it("no file named in NON_SHARDED_SRC declares or registers one", () => {
    const holding = sources
      .filter((file) => reviewedAs(file).length > 0)
      .flatMap((file) => moneyRulesOf(file, codes).map((code) => `${file}: ${code}`));

    expect(holding).toEqual([]);
  });
});

describe("#1356: the readers", () => {
  it("an entry of the reviewed set is a file or a directory, nothing wider", () => {
    expect(names("src/a/x.ts", "src/a/x.ts")).toBe(true);
    expect(names("src/a/x.ts", "src/a/xy.ts")).toBe(false);
    expect(names("src/a/**", "src/a/b/c.ts")).toBe(true);
    expect(names("src/a/**", "src/ab/c.ts")).toBe(false);
  });

  it("a negated pattern and a range leave the file as the shard's config reads it", () => {
    const patterns = ["src/a/**/*.ts", "!src/a/x.ts", "src/b/y.ts:10-20"];

    expect(mutatedBy(patterns)("src/a/z.ts")).toBe(true);
    expect(mutatedBy(patterns)("src/a/x.ts")).toBe(false);
    expect(mutatedBy(patterns)("src/b/y.ts")).toBe(true);
    expect(mutatedBy(patterns)("src/b/other.ts")).toBe(false);
  });

  it("a negation in one shard does not mask a file included by another shard (#1356)", () => {
    const a2aFiles = ["src/a2a/files/**/*.ts", "!src/a2a/files/a2a-file-slots.ts"];
    const a2aServer = ["src/a2a/files/a2a-file-slots.ts"];

    expect(mutatedByShards([a2aFiles, a2aServer])("src/a2a/files/a2a-file-slots.ts")).toBe(true);
    expect(mutatedByShards([a2aFiles])("src/a2a/files/a2a-file-slots.ts")).toBe(false);
  });
});
