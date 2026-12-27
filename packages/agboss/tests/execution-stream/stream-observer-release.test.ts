/**
 * #1613: what an instance keeps of a tree it runs a part of — its recorder and the steps it heard begin — is let go when the
 * last execution of the tree stops here, not only when its root does: a child on a worker, whose root ends elsewhere, leaves nothing.
 */
import { describe, expect, it } from "vitest";
import { ExecutionStreamObserver } from "../../src/app/stream-observer.js";
import { StreamRecording } from "../../src/app/stream-recording.js";
import {
  HandOverReason,
  HandOverSite,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, ms } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const ev = (value: object): never => asFixture<never>(value);

const base = (over: Record<string, unknown> = {}) => ({
  executionId: "root-1",
  parentExecutionId: undefined,
  rootExecutionId: "root-1",
  threadId: "th1",
  tenantId: "t",
  workflow: { name: "desk-workflow" },
  ...over,
});
const child = (id: string) => base({ executionId: id, parentExecutionId: "root-1" });
const step = (key = "k1") =>
  ({
    component: { name: "desk-agent", kind: "agent" },
    nodeId: "desk-agent",
    visitNumber: 1,
    copyNumber: 1,
    idempotencyKey: key,
    validationAttempts: 0,
  }) as const;

function world() {
  const store = new InMemoryExecutionStreamRepository(new InMemoryDatabase());
  const clock = new VirtualClock();
  let asked = 0;
  const recording = new StreamRecording({
    streams: store,
    clock,
    retention: hours(1),
    maxEventsPerTree: 100,
    identityOf: () => {
      asked += 1;
      return Promise.resolve({ threadId: "th1", ownerId: "u1" });
    },
  });
  const observer = new ExecutionStreamObserver(recording);
  const read = async () => {
    for (let at = 0; at < 20; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    return (
      (await store.readAfter({ tenantId: "t", rootExecutionId: "root-1" }, 0, 100))?.events ?? []
    );
  };
  /** `recorders`: how many were made so far, one per identity read. */
  return { observer, clock, read, recorders: () => asked };
}

describe("the recorder of a tree whose root runs elsewhere (#1613)", () => {
  it("is let go when the child that was run here ends, so many trees never pile up", async () => {
    const { observer, recorders } = world();

    for (let tree = 0; tree < 5; tree += 1) {
      const over = { rootExecutionId: `root-${String(tree)}` };
      await observer.onExecutionStart(ev(base({ ...over, executionId: `c-${String(tree)}` })));
      await observer.onExecutionEnd(
        ev({ ...base({ ...over, executionId: `c-${String(tree)}` }), finish: { name: "done" } }),
      );
    }
    await observer.onExecutionStart(ev(child("c-again")));

    // each tree's recorder was made for it and let go at the child's end: the next event of a tree asks again
    expect(recorders()).toBe(6);
    await observer.onExecutionEnd(ev({ ...child("c-again"), finish: { name: "done" } }));
    await observer.onExecutionStart(ev(child("c-last")));
    expect(recorders()).toBe(7);
  });

  it("stays while another execution of the tree runs here: the root's recorder is not swapped by a child's end", async () => {
    const { observer, recorders } = world();

    await observer.onExecutionStart(ev(base()));
    await observer.onExecutionStart(ev(child("c1")));
    await observer.onExecutionStart(ev(child("c2")));
    await observer.onExecutionEnd(ev({ ...child("c1"), finish: { name: "done" } }));
    await observer.onExecutionStop(ev(child("c2")));
    await observer.onActionStart(ev({ ...base(), step: step() }));

    expect(recorders()).toBe(1);
  });

  it("lets the recorder go when the root ends even while a child is still active, clearing stale children", async () => {
    const { observer, recorders } = world();

    await observer.onExecutionStart(ev(base()));
    await observer.onExecutionStart(ev(child("c1")));
    await observer.onExecutionEnd(ev({ ...base(), finish: { name: "done" } }));
    // c1 is still unfinished, yet root ending cleared active set & released recorder #1
    await observer.onExecutionStart(ev(child("c2")));
    await observer.onExecutionEnd(ev({ ...child("c2"), finish: { name: "done" } }));
    // if stale c1 stayed in #active, c2 ending would not have released recorder #2
    await observer.onActionStart(ev({ ...child("c3"), step: step() }));

    expect(recorders()).toBe(3);
  });

  it("keeps the recorder active after onExecutionResume until that execution leaves", async () => {
    const { observer, recorders } = world();

    await observer.onExecutionResume(ev(child("c1")));
    await observer.onExecutionStart(ev(child("c2")));
    await observer.onExecutionEnd(ev({ ...child("c2"), finish: { name: "done" } }));
    await observer.onActionStart(ev({ ...child("c1"), step: step() }));

    expect(recorders()).toBe(1);
  });

  it("is let go when a child pauses or is cancelled or fails on its worker, whatever way it stops", async () => {
    const { observer, recorders } = world();

    await observer.onExecutionStart(ev(child("c1")));
    await observer.onExecutionPause(ev({ ...child("c1"), pending: [] }));
    await observer.onExecutionResume(ev(child("c1")));
    await observer.onExecutionCancel(ev(child("c1")));
    await observer.onExecutionStart(ev(child("c2")));
    await observer.onExecutionError(ev({ ...child("c2"), error: new Error("x") }));
    await observer.onExecutionStart(ev(child("c3")));

    expect(recorders()).toBe(4);
  });

  it("is let go when its step is handed over to another instance, the run never ending here", async () => {
    const { observer, recorders } = world();

    await observer.onExecutionStart(ev(base()));
    await observer.onStepHandedOver(
      ev({
        ...base(),
        step: step(),
        token: 1,
        holderInstanceId: "other",
        reason: HandOverReason.LeaseLost,
        site: HandOverSite.Step,
      }),
    );
    await observer.onExecutionResume(ev(base()));

    expect(recorders()).toBe(2);
  });
});

describe("the steps heard to begin on an execution that stopped (#1613)", () => {
  it("are forgotten with it: a step of the same key that ends later is not timed from a start long gone", async () => {
    const { observer, clock, read } = world();

    await observer.onActionStart(ev({ ...child("c1"), step: step() }));
    await observer.onExecutionError(ev({ ...child("c1"), error: new Error("x") }));
    await clock.advance(ms(5_000));
    await observer.onActionEnd(ev({ ...child("c1"), step: step() }));

    const ended = (await read()).filter((entry) => entry.event.kind === "step-ended");
    expect(ended.map((entry) => (entry.event as { durationMs: number }).durationMs)).toEqual([0]);
  });

  it("only those of the execution that stopped: a sibling's step still ends with its own time", async () => {
    const { observer, clock, read } = world();

    await observer.onActionStart(ev({ ...child("c1"), step: step("a") }));
    await observer.onActionStart(ev({ ...child("c2"), step: step("a") }));
    await clock.advance(ms(250));
    await observer.onExecutionError(ev({ ...child("c1"), error: new Error("x") }));
    await observer.onActionEnd(ev({ ...child("c2"), step: step("a") }));

    const ended = (await read()).filter((entry) => entry.event.kind === "step-ended");
    expect(ended.map((entry) => (entry.event as { durationMs: number }).durationMs)).toEqual([250]);
  });
});
