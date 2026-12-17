/**
 * #1586 — the record of one action visit: what a visit that succeeded, gave nothing, failed or ran past its timeout leaves
 * on its step's frame, and what leaves nothing (a hand-over, a lost lease, a cancel, a limit; no step at all).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { currentFrame } from "../../../src/flow/context/frame.js";
import { ActionCallStatus } from "../../../src/flow/runtime/action-calls.js";
import { outcomeUnknown } from "../../../src/flow/runtime/runners/action.js";
import { recordingOf } from "../../../src/flow/runtime/runners/action-record.js";

vi.mock("../../../src/flow/context/frame.js", () => ({ currentFrame: vi.fn() }));

const STEP = {
  component: { name: "double-action", kind: "action" },
  nodeId: "double-action",
  visitNumber: 2,
  idempotencyKey: "e1:double-action:2",
  callId: undefined,
  itemIndex: undefined,
  copyNumber: 1,
  toolLoopIteration: undefined,
  validationAttempts: 0,
  extra: "not a step record field",
};
const FIRST = new Date("2026-12-17T10:00:00.000Z");
const SECOND = new Date("2026-12-17T10:00:03.000Z");
const records: Record<string, unknown>[] = [];

/** A clock that tells the start, then the end. */
const clockOf = () => {
  const times = [FIRST, SECOND];
  return { now: () => times.shift() ?? SECOND };
};

beforeEach(() => {
  vi.resetAllMocks();
  records.length = 0;
  vi.mocked(currentFrame).mockReturnValue({
    step: STEP,
    // a step error made inside it names no step: it is closed
    isClosed: () => true,
    services: { recordActionCall: (record: Record<string, unknown>) => records.push(record) },
  } as never);
});

describe("#1586: an action visit's record", () => {
  it("a visit that gave a value: its step, input, output, the class of a oneOf, both times", () => {
    const input = { message: { text: "hi" } };

    const value = recordingOf(input, clockOf()).valued(() => ({
      value: { reason: "ok" },
      variant: "ApprovedDto",
    }));

    expect(value).toEqual({ value: { reason: "ok" }, variant: "ApprovedDto" });
    expect(records).toEqual([
      {
        step: expect.objectContaining({ nodeId: "double-action", visitNumber: 2 }) as unknown,
        input,
        output: { reason: "ok" },
        variant: "ApprovedDto",
        status: ActionCallStatus.Succeeded,
        startedAt: FIRST.toISOString(),
        endedAt: SECOND.toISOString(),
      },
    ]);
    expect(records[0]?.step).not.toHaveProperty("extra");
  });

  it("a value with no class has no variant; a void action has neither output nor variant", () => {
    recordingOf({}, clockOf()).valued(() => ({ value: [1, 2] }));
    const none = recordingOf({}, clockOf()).valued(() => undefined);

    expect(none).toBeUndefined();
    expect(records[0]).toMatchObject({ output: [1, 2] });
    expect("variant" in (records[0] ?? {})).toBe(false);
    expect(records[1]).toMatchObject({ status: ActionCallStatus.Succeeded });
    expect("output" in (records[1] ?? {})).toBe(false);
    expect("variant" in (records[1] ?? {})).toBe(false);
  });

  it("a check that throws is a failed visit with the error's record, and the error is thrown on", () => {
    const error = new Error("not a value of oneOf");

    expect(() =>
      recordingOf({ n: 1 }, clockOf()).valued(() => {
        throw error;
      }),
    ).toThrow(error);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      status: ActionCallStatus.Failed,
      input: { n: 1 },
      error: { message: "not a value of oneOf" },
    });
    expect("output" in (records[0] ?? {})).toBe(false);
  });

  it("a failure of the action is failed, one past its timeout is timed out", () => {
    recordingOf({}, clockOf()).failed(new StepError.Action({ action: "a", cause: new Error("x") }));
    recordingOf({}, clockOf()).failed(outcomeUnknown("a", 1000 as never));

    expect(records.map((record) => record.status)).toEqual([
      ActionCallStatus.Failed,
      ActionCallStatus.TimedOut,
    ]);
    expect(records[0]).toMatchObject({ error: { code: "step.action" } });
  });

  it.each([
    ["a lost lease", () => new ExecutionLeaseLostError({ message: "lost" } as never)],
    ["a cancel", () => new ExecutionCancelledError({ message: "cancelled" } as never)],
    [
      "a limit",
      () =>
        new LimitError.Agent({
          key: "k",
          limit: 1,
          actual: 2,
          path: [],
          spentUsd: 0 as never,
          usage: [],
        }),
    ],
  ])("%s is no failure of the action: nothing is recorded", (_name, make) => {
    const recording = recordingOf({}, clockOf());

    recording.failed(make());
    expect(() =>
      recording.valued(() => {
        throw make();
      }),
    ).toThrow();

    expect(records).toEqual([]);
  });

  it("outside a step, or where it keeps no calls, nothing is recorded and the value is given", () => {
    vi.mocked(currentFrame).mockReturnValue(undefined);
    expect(recordingOf({}, clockOf()).valued(() => ({ value: 1 }))).toEqual({ value: 1 });
    vi.mocked(currentFrame).mockReturnValue({ step: STEP, services: {} } as never);
    expect(recordingOf({}, clockOf()).valued(() => ({ value: 2 }))).toEqual({ value: 2 });

    expect(records).toEqual([]);
  });
});
