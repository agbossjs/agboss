/**
 * #1571 (Q1), the ask's epoch on its own: which step key the ask for a visit's missing inputs is under, read from the
 * ask's pause records and the newest operator lift of the thread's history — each rule on its edge: the keys that are
 * no ask of the visit, which closed pause is spent, which question is the same, the newest of the lifts, the root's
 * tree and no history at all.
 */
import { asFixture } from "../../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { HOLD_POLICY_ACTOR } from "../../../src/application/hold-policy.js";
import { askKeyFor, type AskIdentity } from "../../../src/flow/runtime/missing-input-epoch.js";
import { PauseStatus, type PauseRecord } from "../../../src/infrastructure/pause-record.js";
import { StatusTrigger } from "../../../src/turns/status-transition.js";
import { testFrame } from "../../helpers/frame.js";

const frame = testFrame();
const BASE = `${frame.step.idempotencyKey}:missing-input`;
const identity: AskIdentity = { workflow: "pay-workflow", node: "pay-action", fields: ["limit"] };
const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);

/** A pause record of the ask, as stored: `over` says what differs. */
function record(over: Record<string, unknown> = {}): PauseRecord {
  return asFixture<PauseRecord>({
    pauseId: `pause-${String(Math.random())}`,
    stepKey: BASE,
    status: PauseStatus.Pending,
    input: { ...identity },
    ...over,
  });
}

interface Row {
  readonly trigger: StatusTrigger;
  readonly at: Date;
  readonly actor?: string;
}

/** The lift of an operator at `minutes`. */
const lift = (minutes: number, actor?: string): Row => ({
  trigger: StatusTrigger.LiftHold,
  at: at(minutes),
  ...(actor === undefined ? {} : { actor }),
});

/** The key the ask is under, given the tree's pause records and the history's rows (`undefined`: no history). */
function keyOf(records: PauseRecord[], rows?: Row[], who: AskIdentity = identity, over = frame) {
  const calls: unknown[][] = [];
  const key = askKeyFor(
    over,
    {
      pauses: {
        findAllByTenantIdAndRootExecutionId: (...args: unknown[]) => {
          calls.push(["pauses", ...args]);
          return Promise.resolve(records);
        },
      },
      ...(rows === undefined
        ? {}
        : {
            history: {
              statusHistory: (...args: unknown[]) => {
                calls.push(["history", ...args]);
                return Promise.resolve(rows);
              },
            },
          }),
    } as never,
    who,
  );
  return key.then((found) => ({ key: found, calls }));
}

const closed = (over: Record<string, unknown> = {}) =>
  record({ status: PauseStatus.Cancelled, resolvedAt: at(10), ...over });

describe("#1571 Q1: the keys that are an ask of the visit", () => {
  it("no ask yet: the visit's own key", async () => {
    expect((await keyOf([])).key).toBe(BASE);
    expect((await keyOf([record({ stepKey: "another-step:missing-input" })])).key).toBe(BASE);
  });

  it("`…@<n>` of a positive safe integer is an ask of the visit; nothing else of the same prefix is", async () => {
    for (const stepKey of [
      `${BASE}@0`,
      `${BASE}@`,
      `${BASE}@-1`,
      `${BASE}@1.5`,
      `${BASE}@x`,
      `${BASE}x5`,
      `${BASE}-5`,
      `${BASE}@9007199254740993`,
    ])
      expect((await keyOf([record({ stepKey })])).key, stepKey).toBe(BASE);
    expect((await keyOf([record({ stepKey: `${BASE}@2` })])).key).toBe(`${BASE}@2`);
  });

  it("a record of the tree is looked up by tenant and the root's execution", async () => {
    const { calls } = await keyOf([]);

    expect(calls).toEqual([
      ["pauses", frame.execution.tenant.tenantId, frame.execution.executionId],
    ]);
  });
});

describe("#1571 Q1: which pause of the ask is still its ask", () => {
  it("a waiting pause, and one that was answered, keep their key", async () => {
    expect((await keyOf([record()])).key).toBe(BASE);
    for (const status of [PauseStatus.Resolved, PauseStatus.Taken])
      expect((await keyOf([record({ status, answer: { decision: 1 } })], [lift(20)])).key).toBe(
        BASE,
      );
  });

  it("a pause that closed with no answer is spent only once a lift came after it", async () => {
    for (const status of [PauseStatus.Cancelled, PauseStatus.Resolved, PauseStatus.Taken]) {
      const one = record({ status, resolvedAt: at(10) });
      expect((await keyOf([one], [lift(5)])).key, status).toBe(BASE);
      expect((await keyOf([one], [lift(20)])).key, status).toBe(`${BASE}@1`);
    }
  });

  it("a cancelled pause that was reassigned is no closed ask, though its chain's end is missing", async () => {
    const moved = record({
      status: PauseStatus.Cancelled,
      reassignedTo: "gone",
      resolvedAt: at(10),
    });

    expect((await keyOf([moved], [lift(20)])).key).toBe(BASE);
  });

  it("a reassigned pause is read at the end of its chain", async () => {
    const tail = record({ pauseId: "tail", status: PauseStatus.Cancelled, resolvedAt: at(10) });
    const head = record({
      pauseId: "head",
      status: PauseStatus.Cancelled,
      reassignedTo: "tail",
      resolvedAt: at(1),
    });

    // the head closed at 1 and the tail at 10: a lift at 5 is before the tail's close
    expect((await keyOf([head, tail], [lift(5)])).key).toBe(BASE);
    expect((await keyOf([head, tail], [lift(20)])).key).toBe(`${BASE}@1`);
    const live = record({ pauseId: "live" });
    expect((await keyOf([{ ...head, reassignedTo: "live" }, live], [lift(20)])).key).toBe(BASE);
  });

  it("only the same question keeps its key: the workflow, the node and the fields each tell it", async () => {
    for (const other of [
      { workflow: "other-workflow" },
      { node: "other-action" },
      { fields: ["items"] },
      { fields: ["limit", "items"] },
    ]) {
      const found = await keyOf([record({ input: { ...identity, ...other } })]);
      expect(found.key, JSON.stringify(other)).toBe(`${BASE}@1`);
    }
    expect(
      (await keyOf([record({ input: { ...identity, expected: [{ field: "x" }] } })])).key,
    ).toBe(BASE);
  });
});

describe("#1571 Q1: the epoch of the next ask", () => {
  it("the newest ask counts, wherever it stands in the records", async () => {
    const records = [
      closed({ stepKey: `${BASE}@1` }),
      closed({ stepKey: BASE }),
      closed({ stepKey: `${BASE}@2` }),
      closed({ stepKey: `${BASE}@1` }),
    ];

    expect((await keyOf(records, [lift(20)])).key).toBe(`${BASE}@3`);
    expect((await keyOf(records, [])).key).toBe(`${BASE}@2`);
  });

  it("of two records of one epoch the first is the newest: another question there opens the next key", async () => {
    const first = closed({ input: { ...identity, fields: ["items"] } });
    const second = closed();

    expect((await keyOf([first, second], [])).key).toBe(`${BASE}@1`);
  });

  it("a live ask of the question wins over the newest one's epoch", async () => {
    const records = [record({ stepKey: `${BASE}@1` }), closed({ stepKey: `${BASE}@2` })];

    expect((await keyOf(records, [lift(20)])).key).toBe(`${BASE}@1`);
  });
});

describe("#1571 Q1: the lifts of the thread", () => {
  it("only an operator's lift, after the close, and the newest of them, counts", async () => {
    const one = closed();
    const policy = lift(30, HOLD_POLICY_ACTOR);
    const hold: Row = { trigger: StatusTrigger.Hold, at: at(40) };

    expect((await keyOf([one], [policy, hold])).key).toBe(BASE);
    // the newest lift first, an older one last: the newest of all, never the last row
    expect((await keyOf([one], [lift(20), lift(5)])).key).toBe(`${BASE}@1`);
    expect((await keyOf([one], [lift(5), lift(20)])).key).toBe(`${BASE}@1`);
    expect((await keyOf([one], [lift(5), lift(8)])).key).toBe(BASE);
    // the hold policy's own newer lift hides no operator's older one
    expect((await keyOf([one], [lift(20), policy])).key).toBe(`${BASE}@1`);
    // a lift at the very moment of the close is no lift after it
    expect((await keyOf([one], [lift(10)])).key).toBe(BASE);
  });

  it("an ask closed with no time to compare has no lift after it", async () => {
    expect((await keyOf([closed({ resolvedAt: undefined })], [lift(20)])).key).toBe(BASE);
  });

  it("a unit runner's seam has no history: the ask keeps its key", async () => {
    expect((await keyOf([closed()])).key).toBe(BASE);
  });

  it("the history is the root thread's, of the tenant", async () => {
    const root = testFrame();
    const child = asFixture<typeof frame>({
      ...root,
      execution: {
        ...root.execution,
        executionId: "child-execution",
        threadId: "child-thread",
        parent: {
          execution: { ...root.execution, executionId: "root-execution", threadId: "root-thread" },
        },
      },
    });

    const { calls } = await keyOf([closed()], [lift(20)], identity, child);

    expect(calls).toEqual([
      ["pauses", root.execution.tenant.tenantId, "root-execution"],
      ["history", root.execution.tenant.tenantId, "root-thread"],
    ]);
  });
});
