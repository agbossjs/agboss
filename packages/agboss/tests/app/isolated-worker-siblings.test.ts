/**
 * #1616: a step slot follows the work of an isolated child's process, not its first branch, with real processes over one SQLite file: a
 * branch goes on while another waits for a child, and a step that is due works only once the process has a slot again.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runNodeReporting } from "../helpers/process.js";

const SCRIPT = fileURLToPath(new URL("./isolated-sibling-process.ts", import.meta.url));
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "isolated-siblings-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function drive(mode: string): Promise<{ status: string; phases: readonly string[] }> {
  const run = await runNodeReporting(["--import", "tsx", SCRIPT, dir, mode]);
  if (run.status !== 0)
    throw new Error(`the driver failed (${String(run.status)}):\n${run.stderr}\n${run.stdout}`);
  return run.messages[0] as { status: string; phases: readonly string[] };
}

describe("an isolated child one of whose branches waits for a child", () => {
  it("another branch's next step starts beside that child, a slot being free", async () => {
    const { status, phases } = await drive("sibling");

    expect(status).toBe("finished");
    // the child ends only once it is released, and it is released once the second step has run
    expect(phases.indexOf("second")).toBeLessThan(phases.indexOf("done"));
  }, 60_000);

  it("with one slot, the step behind the one that ended waits until the slot is the process's again", async () => {
    const { status, phases } = await drive("between");

    expect(status).toBe("finished");
    expect(phases).toEqual(["work-start", "work-end", "start", "done", "work-start", "work-end"]);
  }, 60_000);
});
