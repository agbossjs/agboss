/**
 * #1366 (ledger-run shard) — the errors of resuming and recovering a run are told apart by their code and their name:
 * a caller (and a log reading `error.name`) tells a run that is not paused from a pause it has not got,
 * and a run with nothing to recover.
 */
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { describe, expect, it, vi } from "vitest";
import { AGBossError } from "../../src/core/errors.js";
import { interruptErrorOf, InterruptKind } from "../../src/app/interrupt-requests.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { RecordEnd } from "../../src/turns/index.js";
import {
  isRecordOver,
  recordEnd,
  treeLostError,
  underFinishingLease,
} from "../../src/run/ended-record.js";
import { restedRunOf } from "../../src/run/rested-run.js";
import { readingGraphOf } from "../../src/run/run-budgets.js";
import { waitingInterruptsOf } from "../../src/run/waiting-pauses.js";
import { NothingToRecoverError } from "../../src/run/continue-agent.js";
import { NotPausedError } from "../../src/run/resume-agent.js";

vi.mock("../../src/run/run-budgets.js", async (original) => ({
  ...(await original<typeof import("../../src/run/run-budgets.js")>()),
  readingGraphOf: vi.fn(),
}));
vi.mock("../../src/run/waiting-pauses.js", async (original) => ({
  ...(await original<typeof import("../../src/run/waiting-pauses.js")>()),
  waitingInterruptsOf: vi.fn(),
}));

describe("#1366: the errors of resuming and recovering a run", () => {
  it.each([
    [NotPausedError, "NotPausedError", "run.not-paused"],
    [PauseError.UnknownPause, "PauseError.UnknownPause", "pause.unknown-pause"],
    [NothingToRecoverError, "NothingToRecoverError", "execution.nothing-to-recover"],
  ])("%s has its own name and code, and says what it was given", (ErrorClass, name, code) => {
    const error = new ErrorClass({ message: "what happened" });

    expect(error).toBeInstanceOf(AGBossError);
    expect(error.name).toBe(name);
    expect(ErrorClass.code).toBe(code);
    expect(error.message).toBe("what happened");
  });
});

describe("ended-record lease and end handling", () => {
  it("reports isRecordOver false for non-errors and unrelated errors", () => {
    expect(isRecordOver("nope")).toBe(false);
    expect(isRecordOver(new Error("plain"))).toBe(false);
  });

  it("builds treeLostError with rootExecutionId and descriptive cause", () => {
    const error = treeLostError("run-9");

    expect(error).toBeInstanceOf(ExecutionLeaseLostError);
    expect(error.rootExecutionId).toBe("run-9");
    expect((error.cause as Error).message).toBe(
      "another instance took the lease: this instance does not record how execution run-9 ended",
    );
  });

  it("runs underFinishingLease with isUndo true, passes holderInstanceId when set, omits when undefined, and always leaves", async () => {
    const leave = vi.fn();
    const enterStep = vi.fn(() => Promise.resolve(leave));
    const write = vi.fn(() => Promise.resolve("ok"));

    const withHolder = {
      leaseExecutionId: "run-1",
      token: 5,
      holderInstanceId: "inst-1",
      enterStep,
    };
    await underFinishingLease(withHolder as never, "run-1", write);
    expect(enterStep).toHaveBeenCalledWith({ isUndo: true });
    expect(write).toHaveBeenCalledWith({ token: 5, holderInstanceId: "inst-1" });
    expect(leave).toHaveBeenCalledTimes(1);

    const noHolder = { leaseExecutionId: "run-1", token: 6, enterStep };
    await underFinishingLease(noHolder as never, "run-1", write);
    expect(write).toHaveBeenLastCalledWith({ token: 6 });
    expect(
      "holderInstanceId" in ((write.mock.calls.at(-1) as unknown[] | undefined)?.[0] as object),
    ).toBe(false);
    expect(leave).toHaveBeenCalledTimes(2);

    const noToken = { leaseExecutionId: "run-1", token: undefined, enterStep };
    await expect(underFinishingLease(noToken as never, "run-1", write)).rejects.toBeInstanceOf(
      ExecutionLeaseLostError,
    );
    expect(leave).toHaveBeenCalledTimes(3);
  });

  it("recordEnd forwards operator reason context and handles Written, LeaseLost, and AlreadyEnded", async () => {
    const completeUnderLease = vi.fn(() => Promise.resolve(RecordEnd.Written));
    const ending = { turns: { completeUnderLease } };
    const cancelled = interruptErrorOf(
      { kind: InterruptKind.Cancel, reason: "user asked" },
      "th-1",
    );

    await recordEnd(ending, { runId: "run-1", turnId: "t-1" }, { error: cancelled, spent: [] });
    expect(completeUnderLease).toHaveBeenCalledWith(
      "t-1",
      expect.objectContaining({ status: "cancelled" }),
      { reason: "user asked" },
      undefined,
    );

    completeUnderLease.mockResolvedValueOnce(RecordEnd.LeaseLost);
    const lost = await recordEnd(
      ending,
      { runId: "run-1", turnId: "t-1" },
      { error: new Error("boom"), spent: [] },
    ).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(ExecutionLeaseLostError);
    expect((lost as ExecutionLeaseLostError).rootExecutionId).toBe("run-1");
    expect(isRecordOver(lost)).toBe(false);

    completeUnderLease.mockResolvedValueOnce(RecordEnd.AlreadyEnded);
    const over = await recordEnd(
      ending,
      { runId: "run-1", turnId: "t-1" },
      { error: new Error("boom"), spent: [] },
    ).catch((e: unknown) => e);
    expect(over).toBeInstanceOf(ExecutionLeaseLostError);
    expect((over as ExecutionLeaseLostError).rootExecutionId).toBe("run-1");
    expect(((over as Error).cause as Error).message).toBe(
      "its record had ended already: this instance does not record how execution run-1 ended",
    );
    expect(isRecordOver(over)).toBe(true);
  });
});

describe("restedRunOf guards", () => {
  const record = { id: "t-1", threadId: "th-1", tenantId: "tenant-1" };

  it("returns undefined without pause seam", async () => {
    expect(await restedRunOf({} as never, record, "run-1")).toBeUndefined();
  });

  it("returns undefined when there are no waiting interrupts", async () => {
    vi.mocked(readingGraphOf).mockReturnValue({ getState: vi.fn() } as never);
    vi.mocked(waitingInterruptsOf).mockResolvedValueOnce([]);
    expect(await restedRunOf({ pause: {} } as never, record, "run-1")).toBeUndefined();
  });

  it("returns undefined when start is missing or unapplied", async () => {
    vi.mocked(waitingInterruptsOf).mockResolvedValue([
      { interruptId: "i1", pauseId: "p1", via: [] },
    ]);
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ values: {} })
      .mockResolvedValueOnce({ values: { start: "" } });
    vi.mocked(readingGraphOf).mockReturnValue({ getState } as never);

    expect(await restedRunOf({ pause: {} } as never, record, "run-1")).toBeUndefined();
    expect(await restedRunOf({ pause: {} } as never, record, "run-1")).toBeUndefined();
  });
});
