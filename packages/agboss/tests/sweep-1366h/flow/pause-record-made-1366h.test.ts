/**
 * #1366: the record a pause step makes carries only the fields that have a value (no `boundAt`
 * without a run or quorum bound, no `remindAt` without a reminder, no `toolLoopIteration` outside
 * a tool loop), lists the branch keys of the waiting step and of every step that launched its
 * executions, and a working-time reminder asks the calendar nothing without a deadline and is set
 * only strictly after the ask.
 */
import { describe, expect, it, vi } from "vitest";
import type { FrameSpec } from "../../../src/flow/context/frame.js";
import {
  boundedDeadlineOf,
  branchKeyOf,
  newRecordOf,
  reminderOf,
} from "../../../src/flow/runtime/pause-record-made.js";
import type { PauseQuestion } from "../../../src/flow/runtime/pause.js";
import { PauseKind } from "../../../src/infrastructure/pause-record.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { hours, minutes, workingHours, type WorkingDuration } from "../../../src/units/index.js";
import { targetOfChannel, type FlatChannel } from "../../helpers/pause-target.js";

const ASKED = new Date("2026-01-01T00:00:00.000Z");

interface StepFacts {
  idempotencyKey: string;
  nodeId: string;
  visitNumber: number;
  copyNumber: number;
  validationAttempts: number;
  component: { name: string; kind: string; promptHash: string; schemaHash: string };
  toolLoopIteration?: number;
}

const stepOf = (nodeId: string, extra: Partial<StepFacts> = {}): StepFacts => ({
  idempotencyKey: `key-${nodeId}`,
  nodeId,
  visitNumber: 1,
  copyNumber: 0,
  validationAttempts: 0,
  component: { name: nodeId, kind: "step", promptHash: "p", schemaHash: "s" },
  ...extra,
});

const frameOf = (step: StepFacts, parent?: FrameSpec): FrameSpec =>
  ({
    step,
    execution: {
      executionId: parent === undefined ? "root" : "child",
      threadId: "t",
      tenant: { tenantId: "acme" },
      workflow: { name: "wf" },
      itemIndex: undefined,
      ...(parent === undefined
        ? {}
        : { parent: { execution: parent.execution, step: parent.step } }),
    },
  }) as never;

const channel: FlatChannel = {
  name: "ops",
  sender: {} as never,
  respondent: {} as never,
};

const question: PauseQuestion = {
  kind: PauseKind.ExternalTask,
  step: "ask",
  input: {},
};

const noCalendar = (): Promise<Date> => Promise.reject(new Error("no calendar"));

describe("#1366: the record a pause step makes", () => {
  it("has no boundAt, remindAt or toolLoopIteration when none applies", async () => {
    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect("boundAt" in record).toBe(false);
    expect("remindAt" in record).toBe(false);
    expect("toolLoopIteration" in record).toBe(false);
    expect("expiresAt" in record).toBe(false);
    // a step with no trace: no span to link the resume to (#1611)
    expect("traceparent" in record).toBe(false);
  });

  it("#1611: keeps the span the pause was asked in as a traceparent", async () => {
    const frame = {
      ...frameOf(stepOf("ask")),
      trace: {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        traceFlags: 0,
        tracestate: "v=1",
      },
    } as FrameSpec;

    const record = await newRecordOf(
      frame,
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.traceparent).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00");
  });

  it("asks the channel's choice with the deadline as a copy, the assignees and the chain's first entry — each only when there (#1356)", async () => {
    const choose = vi.fn((_opening: unknown) => Promise.resolve(undefined));
    const target = targetOfChannel({ ...channel, expiresIn: hours(2) });

    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      target,
      question,
      new VirtualClock(ASKED),
      noCalendar,
      undefined,
      choose,
      { assignment: { assignees: ["ann"] } },
    );
    await newRecordOf(
      frameOf(stepOf("ask")),
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
      undefined,
      choose,
    );

    const [withDeadline, bare] = choose.mock.calls.map(
      ([opening]) => opening as Record<string, unknown>,
    );
    expect(withDeadline).toStrictEqual({
      expiresAt: record.expiresAt,
      assignees: ["ann"],
      trail: [
        {
          action: "opened",
          at: ASKED,
          target: target.name,
          expiresAt: record.expiresAt,
          assignees: ["ann"],
        },
      ],
    });
    expect(withDeadline?.expiresAt).not.toBe(record.expiresAt);
    expect(bare).toStrictEqual({
      trail: [{ action: "opened", at: ASKED, target: target.name }],
    });
  });

  it("carries the toolLoopIteration of a step inside a tool loop", async () => {
    const record = await newRecordOf(
      frameOf(stepOf("ask", { toolLoopIteration: 3 })),
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.toolLoopIteration).toBe(3);
  });

  it("carries the reminder when the deadline is far enough, as an instant", async () => {
    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      targetOfChannel({ ...channel, expiresIn: hours(2), remindBefore: hours(1) }),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.remindAt).toEqual(new Date(ASKED.getTime() + hours(1)));
    expect(record.expiresAt).toEqual(new Date(ASKED.getTime() + hours(2)));
  });

  it("materializes the limits from the target alone: a call with no hooks gets the cap and the counts together (#1307, Q-D)", async () => {
    const target = {
      ...targetOfChannel({ ...channel, expiresIn: hours(2) }),
      escalationLimits: { maxExtensions: 3, maxReassignments: 0, maxTotalTimeout: hours(5) },
    };

    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      target,
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.firstAskedAt).toEqual(ASKED);
    expect(record.maxExpiresAt).toEqual(new Date(ASKED.getTime() + hours(5)));
    expect(record.escalationLimits).toEqual({ maxExtensions: 3, maxReassignments: 0 });
    // the cap caps the pause's own wait when that is longer
    const capped = await newRecordOf(
      frameOf(stepOf("ask")),
      { ...target, timeout: hours(9) },
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );
    expect(capped.expiresAt).toEqual(record.maxExpiresAt);
  });

  it("a cap with no wait of its own is no deadline: the pause waits for ever, under a cap that is recorded", async () => {
    const target = {
      ...targetOfChannel(channel),
      escalationLimits: { maxTotalTimeout: hours(5) },
    };

    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      target,
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect("expiresAt" in record).toBe(false);
    expect(record.maxExpiresAt).toEqual(new Date(ASKED.getTime() + hours(5)));
  });

  it("a target with no limits makes a record with an empty escalationLimits and no maxExpiresAt", async () => {
    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.escalationLimits).toEqual({});
    expect("maxExpiresAt" in record).toBe(false);
  });

  it("lists only its own branch key for a step of a root execution", async () => {
    const record = await newRecordOf(
      frameOf(stepOf("ask")),
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.branchKeys).toEqual(["root:ask:1"]);
  });

  it("lists the launching step's key before its own for a child execution", async () => {
    const launcher = frameOf(stepOf("launch"));
    const record = await newRecordOf(
      frameOf(stepOf("ask"), launcher),
      targetOfChannel(channel),
      question,
      new VirtualClock(ASKED),
      noCalendar,
    );

    expect(record.branchKeys).toEqual(["root:launch:1", "child:ask:1"]);
  });

  it("branchKeyOf names execution, node, visit and item index", () => {
    expect(branchKeyOf({ executionId: "e", nodeId: "n", visitNumber: 2, itemIndex: 4 })).toBe(
      "e:n:2:4",
    );
    expect(branchKeyOf({ executionId: "e", nodeId: "n", visitNumber: 2 })).toBe("e:n:2");
  });
});

describe("#1366: the deadline fields hold only what is set", () => {
  it("a pause with only its own deadline has no boundAt key", () => {
    const own = new Date(ASKED.getTime() + minutes(10));

    const fields = boundedDeadlineOf({ execution: {} } as never, own);

    expect(Object.keys(fields).sort()).toEqual(["expiresAt", "expiryBound"]);
  });
});

describe("#1366: a working-time reminder asks the calendar only for a deadline", () => {
  it("asks nothing and is none when there is no deadline, whatever the lead", async () => {
    const asked: number[] = [];
    const counting = (from: Date, amount: WorkingDuration): Promise<Date> => {
      asked.push(amount.amount);
      return Promise.resolve(new Date(from.getTime() + amount.amount));
    };

    const none = await reminderOf(
      ASKED,
      { expiresAt: undefined, expiresIn: workingHours(8) },
      workingHours(1),
      counting,
    );

    expect(none).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("is none when the calendar's instant is not after the ask (or is the ask itself)", async () => {
    const expiresAt = new Date(ASKED.getTime() + hours(8));
    const deadline = { expiresAt, expiresIn: workingHours(8) };

    const same = await reminderOf(ASKED, deadline, workingHours(1), () => Promise.resolve(ASKED));
    const before = await reminderOf(ASKED, deadline, workingHours(1), () =>
      Promise.resolve(new Date(ASKED.getTime() - 1)),
    );

    expect(same).toBeUndefined();
    expect(before).toBeUndefined();
  });
});
