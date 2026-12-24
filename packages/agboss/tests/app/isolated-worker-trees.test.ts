/**
 * #1286: a tree of `IsolatedWorker` children, with real processes over one SQLite file. Below the first level a child's parent runs in a
 * process of its own too, and only the process that waits for a child notices that its worker died: that one puts the child back in the
 * queue, and a live instance starts a new process for it. `isolated-tree-process.ts` is the process.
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

describe("#1286: trees of isolated children", () => {
  it("a child, its child and that one's child each run in a process of their own, to the end", async () => {
    const summary = await drive("nested");

    expect(summary.status).toBe("finished");
    expect(phasesOf(summary)).toBe("middle middle start done");
    expect(new Set(summary.lines.map((line) => line.pid)).size).toBe(3);
  }, 120_000);

  it("the process of a waiting child is killed: its child runs on, and the tree ends in a new process", async () => {
    const summary = await drive("crash");

    expect(summary.status).toBe("finished");
    expect(summary.lines[1]?.pid).toBe(summary.killed);
    expect(phasesOf(summary)).toContain("done");
  }, 180_000);
});
