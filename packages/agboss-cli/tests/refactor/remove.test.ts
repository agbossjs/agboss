/**
 * #1625 AC3 — `agboss remove <target> (--dry-run | --yes)`: the component unwired from everything that lists it and its
 * files deleted; a removal that breaks the project is exit 3, `refactor.breaks-graph`, with the problems and nothing written.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { agboss } from "../cli/agboss.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const treeOf = (root: string, dir = ""): Record<string, string> =>
  Object.fromEntries(
    readdirSync(join(root, dir)).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules" || name === ".agboss") return [];
      return statSync(join(root, path)).isDirectory()
        ? Object.entries(treeOf(root, path))
        : [[path, readFileSync(join(root, path), "utf8")]];
    }),
  );

let desk: string;
beforeEach(async () => {
  desk = await makeDesk("remove");
}, 60_000);

const remove = async (...argv: string[]) => {
  const run = await agboss(["remove", ...argv, "--json"], desk);
  return { run, envelope: JSON.parse(run.stdout) as { ok: boolean; result?: any; error?: any } };
};

describe("AC3: agboss remove", () => {
  it("AC3: --dry-run lists the unwired and deleted files and touches nothing", async () => {
    const before = treeOf(desk);

    const { run, envelope } = await remove("refund-tool", "--dry-run");

    expect(run.code, run.stderr).toBe(0);
    expect(envelope.result.dryRun).toBe(true);
    expect(envelope.result.deleted).toEqual(
      expect.arrayContaining([expect.stringMatching(/refund\.tool\.ts$/)]),
    );
    expect(envelope.result.modified).toEqual(
      expect.arrayContaining([expect.stringMatching(/billing\.agent\.ts$/)]),
    );
    expect(treeOf(desk)).toEqual(before);
  }, 180_000);

  it("AC3: --yes unwires a tool from its agent and deletes its files; agboss check passes", async () => {
    const { run } = await remove("refund-tool", "--yes");

    expect(run.code, run.stderr).toBe(0);
    const tree = treeOf(desk);
    expect(Object.keys(tree).some((file) => file.includes("refund.tool"))).toBe(false);
    expect(
      Object.entries(tree)
        .filter(
          ([file, text]) =>
            (file.startsWith("src/") || file.startsWith("tests/")) && text.includes("RefundTool"),
        )
        .map(([file]) => file),
    ).toEqual([]);
    expect((await agboss(["check", "--json"], desk)).code).toBe(0);
  }, 240_000);

  it("AC3: --keep-files unwires and keeps the files", async () => {
    const { run } = await remove("refund-tool", "--yes", "--keep-files");

    expect(run.code, run.stderr).toBe(0);
    expect(existsSync(join(desk, "src/tools/refund.tool.ts"))).toBe(true);
    expect(readFileSync(join(desk, "src/agents/billing/billing.agent.ts"), "utf8")).not.toContain(
      "RefundTool",
    );
  }, 240_000);

  it("AC3: a removal that leaves a reference behind is exit 3, refactor.breaks-graph, with the problems and zero writes", async () => {
    writeFiles(desk, {
      "src/legacy.ts":
        'import { RefundTool } from "./tools/refund.tool.js";\nexport const keep = [RefundTool];\n',
    });
    const before = treeOf(desk);

    const { run, envelope } = await remove("refund-tool", "--yes");

    expect(run.code).toBe(3);
    expect(envelope.error.code).toBe("refactor.breaks-graph");
    expect(envelope.error.details.problems.length).toBeGreaterThan(0);
    expect(treeOf(desk)).toEqual(before);
  }, 240_000);

  it("AC3: no --dry-run or --yes is exit 2; an unknown target exit 2", async () => {
    const none = await remove("refund-tool");
    const unknown = await remove("refnd-tool", "--yes");

    expect(none.envelope.error.code).toBe("usage.confirmation-required");
    expect(unknown.envelope.error).toMatchObject({
      code: "refactor.not-found",
      details: { closest: "refund-tool" },
    });
  }, 120_000);
});
