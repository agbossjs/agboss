/**
 * #333: the answers a pass took are marked `Taken` when it returned; after a pass that rests, an answer whose interrupt still
 * waits was given to no step: it stays `Resolved` for the next pass, and the log says so.
 */
import { describe, expect, it, vi } from "vitest";
import { markTaken } from "../../src/app/tree-resume.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS, PauseStatus } from "../../src/infrastructure/pause-record.js";
import { treeResumeOf } from "../../src/run/resume-map.js";
import type { WaitingInterrupt } from "../../src/run/waiting-pauses.js";
import { MID, pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

const mocks = vi.hoisted(() => ({ waiting: [] as unknown[], reads: [] as unknown[] }));
vi.mock("../../src/run/run-budgets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/run/run-budgets.js")>()),
  readingGraphOf: () => "the graph",
}));
vi.mock("../../src/run/waiting-pauses.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/run/waiting-pauses.js")>()),
  waitingInterruptsOf: (_graph: unknown, tree: unknown) => {
    mocks.reads.push(tree);
    return Promise.resolve(mocks.waiting);
  },
}));

const at = (pauseId: string): WaitingInterrupt => ({
  interruptId: `i-${pauseId}`,
  pauseId,
  via: [],
});

/** A pass that took the answers of `p-1` and `p-2`, and left the interrupts of `waiting`. */
async function after(
  waiting: readonly string[],
  rests: boolean,
  takenByStep: readonly string[] = [],
) {
  mocks.reads.length = 0;
  mocks.waiting = waiting.map(at);
  const pauses = new InMemoryPausedExecutionRepository();
  for (const id of ["p-1", "p-2"]) {
    await pauses.findOrCreateByStepKey(pauseOf(id, `run-1:s:1:${id}`));
    const answer = { decision: { approved: true }, actor: { id: "desk" } };
    await pauses.resolveByTenantIdAndPauseId("default", id, answer, MID, NO_RECIPIENTS);
  }
  const records = await pauses.findAllByTenantIdAndRootExecutionId("default", "run-1");
  const resume = treeResumeOf(["p-1", "p-2"].map(at), records);
  if (resume === undefined) throw new Error("no answer to take");
  for (const id of takenByStep) await pauses.markTakenByTenantIdAndPauseId("default", id);
  const warn = vi.fn();
  await markTaken({ pause: { pauses }, log: { warn } } as never, resume, rests);
  const statuses = await Promise.all(
    ["p-1", "p-2"].map(
      async (id) => (await pauses.findByTenantIdAndPauseId("default", id))?.status,
    ),
  );
  return { statuses, warn };
}

const { Taken, Resolved } = PauseStatus;

describe("the answers a pass took", () => {
  it("one whose interrupt still waits after the pass stays recorded, told in the log; the others are taken", async () => {
    const { statuses, warn } = await after(["p-2"], true);

    expect(statuses).toEqual([Taken, Resolved]);
    expect(mocks.reads).toEqual([{ tenantId: "default", runId: "run-1" }]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "pause.answer-not-taken",
      expect.stringContaining("execution run-1 reached no step: it stays recorded"),
      { executionId: "run-1", tenantId: "default", pauseId: "p-2" },
    );
  });

  it("all are taken when nothing waits, and one its own step took is no answer left over", async () => {
    for (const { statuses, warn } of [await after([], true), await after(["p-2"], true, ["p-2"])]) {
      expect(statuses).toEqual([Taken, Taken]);
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("a pass that does not rest left nothing waiting: its checkpoint is not read again", async () => {
    const { statuses } = await after(["p-2"], false);

    expect(statuses).toEqual([Taken, Taken]);
    expect(mocks.reads).toEqual([]);
  });
});
