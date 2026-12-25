/**
 * How CI's shards share the test files. vitest deals them out by a hash of the path, so one shard of eight worked four times as
 * long as another (457 s against 1 837 s of tests in one run), and a long file that starts last keeps a runner for it alone:
 * on a slow runner that shard ran into the job's 25 minutes.
 *
 * Here the longest file goes to the shard with the least work so far. The seconds are CI's (`long-files.json`: every file of
 * 10 s and more; the mean of two runs); a file that is not in it counts as a short one. A number that is out of date makes a
 * shard longer, never a file lost: each file is in exactly one shard, whatever the numbers say.
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/** What a file costs beside its tests: its setup and its imports. */
const EACH = 2;

const longFiles = JSON.parse(
  readFileSync(new URL("./long-files.json", import.meta.url), "utf8"),
) as Readonly<Record<string, number>>;

export const secondsOf = (path: string): number => (longFiles[path] ?? 0) + EACH;

/** The longest first; files of one length by their path, so that every runner deals them out alike. */
export const longestFirst = (paths: readonly string[]): string[] =>
  [...paths].sort((a, b) => secondsOf(b) - secondsOf(a) || (a < b ? -1 : 1));

/** The files of each of `count` shards. */
export function shardsOf(paths: readonly string[], count: number): readonly (readonly string[])[] {
  const shards = Array.from({ length: count }, () => ({ seconds: 0, paths: [] as string[] }));
  for (const path of longestFirst(paths)) {
    const least = shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best));
    least.paths.push(path);
    least.seconds += secondsOf(path);
  }
  return shards.map((shard) => shard.paths);
}

export class EvenShards extends BaseSequencer {
  #pathOf(file: TestSpecification): string {
    return relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/");
  }

  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;
    if (shard === undefined) return Promise.resolve(files);
    const mine = new Set(
      shardsOf(
        files.map((file) => this.#pathOf(file)),
        shard.count,
      )[shard.index - 1],
    );
    return Promise.resolve(files.filter((file) => mine.has(this.#pathOf(file))));
  }

  /** A run of all files keeps vitest's own order (what failed last, first). */
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    if (this.ctx.config.shard === undefined) return super.sort(files);
    const at = new Map(
      longestFirst(files.map((file) => this.#pathOf(file))).map((path, i) => [path, i]),
    );
    const place = (file: TestSpecification): number => at.get(this.#pathOf(file)) ?? 0;
    return [...files].sort((a, b) => place(a) - place(b));
  }
}
