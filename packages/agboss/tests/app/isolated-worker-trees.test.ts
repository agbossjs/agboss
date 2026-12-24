/**
 * #1616 L5: a tree of `IsolatedWorker` children under a cap of 1 never deadlocks, with real processes over one SQLite file: each level
 * is a child at work, and a child that waits for its own leaves them its place — nested, for several at once, and after the process of a
 * waiting one is killed. `isolated-tree-process.ts` is the process.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runNodeReporting } from "../helpers/process.js";

const SCRIPT = fileURLToPath(new URL("./isolated-tree-process.ts", import.meta.url));
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "isolated-trees-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Summary {
  readonly status: string;
  readonly lines: readonly { readonly phase: string; readonly pid: number }[];
  readonly before?: readonly string[];
  readonly killed?: number;
}

/** One run of the driver in `mode` to its end. */
async function drive(mode: string): Promise<Summary> {
  const run = await runNodeReporting(["--import", "tsx", SCRIPT, dir, mode]);
  if (run.status !== 0)
    throw new Error(`the driver failed (${String(run.status)}):\n${run.stderr}\n${run.stdout}`);
  return run.messages[0] as Summary;
}

const phasesOf = (summary: Summary): string => summary.lines.map((line) => line.phase).join(" ");

describe("#1616 L5: trees of isolated children under a cap of 1", () => {
  it("a child, its child and that one's child each run in a process of their own, to the end", async () => {
    const summary = await drive("nested");

    expect(summary.status).toBe("finished");
    expect(phasesOf(summary)).toBe("middle middle start done");
    expect(new Set(summary.lines.map((line) => line.pid)).size).toBe(3);
  }, 120_000);

  it("a child that waits for three at once: they run one after another, none beside another", async () => {
    const summary = await drive("several");

    expect(summary.status).toBe("finished");
    expect(phasesOf(summary)).toBe("start done start done start done");
  }, 120_000);

  it("the process of a waiting child is killed: its child runs on, and the tree ends in a new process", async () => {
    const summary = await drive("crash");

    expect(summary.before).toEqual(["2 running waiting", "3 running waiting", "4 running"]);
    expect(summary.status).toBe("finished");
    expect(summary.lines[1]?.pid).toBe(summary.killed);
    expect(phasesOf(summary)).toContain("done");
  }, 180_000);
});

describe("a chain of isolated children longer than the instance's step slots", () => {
  it("ends on one instance: a process that only waits for its child leaves it the slot", async () => {
    const summary = await drive("slots");

    expect(summary.status).toBe("finished");
    expect(phasesOf(summary)).toBe("middle middle start done");
    expect(new Set(summary.lines.map((line) => line.pid)).size).toBe(3);
  }, 60_000);

  it("two chains at once: never more processes work than there are slots, before and after their children", async () => {
    const summary = await drive("chains");

    expect(summary.status).toBe("finished finished");
    let atWork = 0;
    const counts = summary.lines.map(({ phase }) => {
      if (phase === "work-start" || phase === "start") atWork += 1;
      if (phase === "work-end" || phase === "done") atWork -= 1;
      return atWork;
    });
    // each chain: two children that work before and after their own, and the last one's step
    expect(summary.lines).toHaveLength(20);
    expect(Math.max(...counts)).toBe(2);
  }, 120_000);

  it("a child whose one branch works keeps its slot while the other branch waits for a child", async () => {
    const summary = await drive("branches");

    expect(summary.status).toBe("finished");
    expect(phasesOf(summary)).toBe("start start done done");
    expect(new Set(summary.lines.map((line) => line.pid)).size).toBe(2);
  }, 120_000);
});
