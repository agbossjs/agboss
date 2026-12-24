/**
 * #1571 (Q1), the ask's epoch on its own: which step key the ask for a visit's missing inputs is under, read from the
 * ask's pause records and the marks an operator's lift left in the tree's keys — each rule on its edge: the keys that are
 * no ask of the visit, which closed pause is spent, which question is the same, the newest ask's own mark, the root's
 * tree and no tree keys at all. The marks themselves are the lift's: `missing-input-epoch-lift.test.ts`.
 */
import { asFixture } from "../../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { askKeyFor, type AskIdentity } from "../../../src/flow/runtime/missing-input-epoch.js";
import { PauseStatus, type PauseRecord } from "../../../src/infrastructure/pause-record.js";
import { testFrame } from "../../helpers/frame.js";

const frame = testFrame();
const BASE = `${frame.step.idempotencyKey}:missing-input`;
const identity: AskIdentity = { workflow: "pay-workflow", node: "pay-action", fields: ["limit"] };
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

/** The key the ask is under, given the tree's pause records and the pauses a lift marked (`undefined`: no tree keys). */
function keyOf(
  records: PauseRecord[],
  marked?: readonly string[],
  who: AskIdentity = identity,
  over = frame,
) {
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
      ...(marked === undefined
        ? {}
        : {
            trees: {
              findByIdInTree: (tree: unknown, id: string) => {
                calls.push(["tree", tree, id]);
                const isMarked = marked.some((one) => id === `@agboss/ask-lifted/${one}`);
                return Promise.resolve(isMarked ? { holdEpoch: 1 } : undefined);
              },
            },
          }),
    } as never,
    who,
  );
  return key.then((found) => ({ key: found, calls }));
}

const closed = (over: Record<string, unknown> = {}) =>
  record({ pauseId: "closed", status: PauseStatus.Cancelled, ...over });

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
      expect(
        (await keyOf([closed({ status, answer: { decision: 1 } })], ["closed"])).key,
        status,
      ).toBe(BASE);
  });

  it("a pause that closed with no answer is spent only once a lift marked it", async () => {
    for (const status of [PauseStatus.Cancelled, PauseStatus.Resolved, PauseStatus.Taken]) {
      expect((await keyOf([closed({ status })], ["another"])).key, status).toBe(BASE);
      expect((await keyOf([closed({ status })], ["closed"])).key, status).toBe(`${BASE}@1`);
    }
  });

  it("a cancelled pause that was reassigned is no closed ask, though its chain's end is missing", async () => {
    expect((await keyOf([closed({ reassignedTo: "gone" })], ["closed"])).key).toBe(BASE);
  });

  it("a reassigned pause is read at the end of its chain", async () => {
    const tail = closed({ pauseId: "tail" });
    const head = closed({ pauseId: "head", reassignedTo: "tail" });

    // the mark that counts is the tail's: the head closed by its reassignment, not without an answer
    expect((await keyOf([head, tail], ["head"])).key).toBe(BASE);
    expect((await keyOf([head, tail], ["tail"])).key).toBe(`${BASE}@1`);
    const live = record({ pauseId: "live" });
    expect((await keyOf([{ ...head, reassignedTo: "live" }, live], ["head"])).key).toBe(BASE);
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
      closed({ pauseId: "one", stepKey: `${BASE}@1` }),
      closed({ pauseId: "zero", stepKey: BASE }),
      closed({ pauseId: "two", stepKey: `${BASE}@2` }),
      closed({ pauseId: "one-again", stepKey: `${BASE}@1` }),
    ];

    expect((await keyOf(records, ["two"])).key).toBe(`${BASE}@3`);
    // the marks of the asks before it are their own lifts, not one of the newest
    expect((await keyOf(records, ["zero", "one", "one-again"])).key).toBe(`${BASE}@2`);
  });

  it("of two records of one epoch the first is the newest: another question there opens the next key", async () => {
    const first = closed({ input: { ...identity, fields: ["items"] } });
    const second = closed();

    expect((await keyOf([first, second], [])).key).toBe(`${BASE}@1`);
  });

  it("a live ask of the question wins over the newest one's epoch", async () => {
    const records = [record({ stepKey: `${BASE}@1` }), closed({ stepKey: `${BASE}@2` })];

    expect((await keyOf(records, ["closed"])).key).toBe(`${BASE}@1`);
  });
});

describe("#1571 Q1: where the lift's mark is read", () => {
  it("a unit runner's seam has no tree keys: the ask keeps its key", async () => {
    expect((await keyOf([closed()])).key).toBe(BASE);
  });

  it("under the root's execution, of the tenant, by the pause's id", async () => {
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

    const { calls } = await keyOf([closed()], ["closed"], identity, child);

    expect(calls).toEqual([
      ["pauses", root.execution.tenant.tenantId, "root-execution"],
      [
        "tree",
        { tenantId: root.execution.tenant.tenantId, rootExecutionId: "root-execution" },
        "@agboss/ask-lifted/closed",
      ],
    ]);
  });
});
