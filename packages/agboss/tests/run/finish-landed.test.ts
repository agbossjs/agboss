/**
 * #1850 — the write of a finish that landed and still rejected (a connection lost after its commit): the run is finished, never
 * failed over its own answer. And a terminal write names a lease this holder has: a yielded one is taken back for it.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { underFinishingLease } from "../../src/run/ended-record.js";
import { writtenTurnOf } from "../../src/run/written-turn.js";
import type { TurnOutcome } from "../../src/turns/index.js";
import { usd } from "../../src/units/index.js";

const OUTCOME: TurnOutcome = {
  ...{ replyWith: "done", status: "answered", stopReason: "", route: [], steps: [] },
  costUsd: usd(0),
};
const LOST = new Error("connection reset");

/** The store's answers to the writes, in order, and what its record says afterwards. */
function finishing(answers: readonly (boolean | Error)[], status: string | Error) {
  const left = [...answers];
  const completeUnlessInterrupted = vi.fn(() => {
    const answer = left.shift();
    return typeof answer === "boolean" ? Promise.resolve(answer) : Promise.reject(answer ?? LOST);
  });
  const byIds = () =>
    status instanceof Error ? Promise.reject(status) : Promise.resolve([{ status }]);
  const ctx = { runId: "run-1", deps: { turns: { completeUnlessInterrupted, byIds } } };
  const turn = { existingTurnId: "turn-1", paused: false };
  return { completeUnlessInterrupted, written: () => writtenTurnOf(ctx as never, OUTCOME, turn) };
}

describe("#1850: a finish whose write rejects", () => {
  it.each([
    ["landed, and the second is refused over it", [LOST, false], "answered"],
    ["landed, and the second rejects too", [LOST, LOST], "answered"],
    ["did not land, and the second is written", [LOST, true], "running"],
  ] as const)("%s: the run is finished", async (_what, answers, status) => {
    const { written, completeUnlessInterrupted } = finishing(answers, status);

    expect(await written()).toBe("turn-1");
    expect(completeUnlessInterrupted).toHaveBeenCalledTimes(2);
  });

  it("known not to be recorded: the run fails with the store's error", async () => {
    await expect(finishing([LOST, LOST], "running").written()).rejects.toBe(LOST);
  });

  it("refused the second time, by a mark or a lost lease: ends as the refusal, never as a failure", async () => {
    const refused = finishing([LOST, false], "running").written();

    await expect(refused).rejects.toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("not known, the record cannot be read: handed over, nothing is undone by a guess", async () => {
    const unknown = finishing([LOST, LOST], new Error("down")).written();

    await expect(unknown).rejects.toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("handed over by the lease's scope: not asked again", async () => {
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "run-1" });
    const { written, completeUnlessInterrupted } = finishing([lost], "running");

    await expect(written()).rejects.toBe(lost);
    expect(completeUnlessInterrupted).toHaveBeenCalledOnce();
  });
});

describe("#1850: the lease a terminal write names", () => {
  /** A yielded lease; taken back it has `token`. */
  function yielded(token: number | undefined) {
    const leave = vi.fn();
    const lease = {
      ...{ leaseExecutionId: "run-1", token: undefined as number | undefined },
      enterStep: vi.fn(() => {
        lease.token = token;
        return Promise.resolve(leave);
      }),
    };
    return { lease: lease as never, enterStep: lease.enterStep, leave };
  }

  it("a yielded one is taken back first, as an undo, and let go after the write", async () => {
    const { lease, enterStep, leave } = yielded(8);
    const write = vi.fn(() => {
      expect(leave).not.toHaveBeenCalled();
      return Promise.resolve("written");
    });

    expect(await underFinishingLease(lease, "run-1", write)).toBe("written");
    expect(enterStep).toHaveBeenCalledExactlyOnceWith({ isUndo: true });
    expect(write).toHaveBeenCalledExactlyOnceWith({ token: 8 });
    expect(leave).toHaveBeenCalledOnce();
  });

  it("one that is not there any more writes nothing", async () => {
    const { lease, leave } = yielded(undefined);
    const write = vi.fn(() => Promise.resolve("written"));

    await expect(underFinishingLease(lease, "run-1", write)).rejects.toBeInstanceOf(
      ExecutionLeaseLostError,
    );
    expect(write).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledOnce();
  });

  it("a run under another's lease, or none, names none", async () => {
    const { lease, enterStep } = yielded(8);
    const write = vi.fn(() => Promise.resolve("written"));

    await underFinishingLease(lease, "run-2", write);
    await underFinishingLease(undefined, "run-1", write);

    expect(enterStep).not.toHaveBeenCalled();
    expect(write.mock.calls).toEqual([[undefined], [undefined]]);
  });
});
