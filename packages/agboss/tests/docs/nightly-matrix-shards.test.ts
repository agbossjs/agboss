/**
 * #1253, #1553: the nightly matrices run the `unit` and `faults` projects in shards, one runner each. A shard left out
 * of the list, or an `of` that no longer matches it, would leave test files that no night runs and still be green; and a
 * whole project on one runner outgrew the job's time limit, so the Node matrix ended cancelled night after night.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repo = new URL("../../../../", import.meta.url).pathname;

/** The shards a workflow's matrix lists, by project: `3/3` for each `{ project, shard, of }`. */
function shardsOf(workflow: string): Readonly<Record<string, readonly string[]>> {
  const text = readFileSync(join(repo, ".github/workflows", workflow), "utf8");
  const listed: Record<string, string[]> = {};
  for (const [, project = "", shard = "", of = ""] of text.matchAll(
    /- \{ project: (\w+), shard: (\d+), of: (\d+) \}/g,
  ))
    (listed[project] ??= []).push(`${shard}/${of}`);
  return listed;
}

/** Every shard of a project in `count` parts, once. */
const allOf = (count: number): readonly string[] =>
  Array.from({ length: count }, (_, index) => `${String(index + 1)}/${String(count)}`);

describe.each(["node-matrix.yml", "langchain-matrix.yml"])("%s", (workflow) => {
  it("runs both projects, each in more than one shard, every shard once", () => {
    const listed = shardsOf(workflow);

    expect(Object.keys(listed).sort()).toEqual(["faults", "unit"]);
    for (const [project, shards] of Object.entries(listed)) {
      expect(shards.length, project).toBeGreaterThan(1);
      expect(shards, project).toEqual(allOf(shards.length));
    }
  });

  it("hands vitest the project and the shard of the matrix", () => {
    const text = readFileSync(join(repo, ".github/workflows", workflow), "utf8").replace(
      /\s+/g,
      " ",
    );

    expect(text).toContain(
      "vitest run --project ${{ matrix.part.project }} --shard=${{ matrix.part.shard }}/${{ matrix.part.of }}",
    );
  });
});
