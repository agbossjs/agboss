import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { longestFirst, secondsOf, shardsOf } from "./even-shards.js";

const LONG = Object.keys(
  JSON.parse(readFileSync(new URL("./long-files.json", import.meta.url), "utf8")) as object,
);
const SHORT = Array.from(
  { length: 3000 },
  (_none, index) => `tests/short-${String(index)}.test.ts`,
);
const total = (paths: readonly string[]): number =>
  paths.reduce((sum, path) => sum + secondsOf(path), 0);

describe("the shards of CI", () => {
  it("each file is in exactly one shard, however the files are given", () => {
    const files = [...SHORT, ...LONG];
    const shards = shardsOf(files, 8);

    expect(shards.flat().sort()).toEqual([...files].sort());
    expect(shardsOf([...files].reverse(), 8)).toEqual(shards);
  });

  it("no shard has more than a tenth above another's work, and each starts with its longest file", () => {
    const shards = shardsOf([...SHORT, ...LONG], 8);
    const work = shards.map(total);

    expect(Math.max(...work)).toBeLessThan(Math.min(...work) * 1.1);
    for (const shard of shards) expect(longestFirst(shard)).toEqual(shard);
  });

  it("fewer files than shards: the rest are empty", () => {
    expect(shardsOf(["a.test.ts"], 3)).toEqual([["a.test.ts"], [], []]);
  });

  it("every long file that is named exists", () => {
    expect(LONG.filter((path) => !existsSync(new URL(`../../${path}`, import.meta.url)))).toEqual(
      [],
    );
  });
});
