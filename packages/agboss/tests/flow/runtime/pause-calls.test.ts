/**
 * #1609 — the A2A calls a pause keeps with its interrupt: written only when there are some, read back by the task that wrote
 * them, from the graph it is a node of, and only the calls of the step that asks.
 */
import { describe, expect, it } from "vitest";
import type { FrameSpec } from "../../../src/flow/context/frame.js";
import type { A2ACallRecord } from "../../../src/flow/runtime/a2a-calls.js";
import { pauseInterruptOf, recordCallsBeforePause } from "../../../src/flow/runtime/pause-calls.js";
import { PauseStatus } from "../../../src/infrastructure/pause-record.js";
import { AsyncLocalStorageProviderSingleton } from "../../../src/langchain-adapter/runnables.js";
import { asFixture } from "../../helpers/as-fixture.js";

/** The pause of a step whose channel was asked. */
const ASKED = { status: PauseStatus.Pending, isSent: true };

const callOf = (idempotencyKey: string): A2ACallRecord =>
  asFixture<A2ACallRecord>({ agent: "pager-agent", step: { idempotencyKey } });

/** The frame of the step `key`, which made `made`, and what is recorded in it. */
function stepOf(key: string, made: readonly A2ACallRecord[] = []) {
  const recorded: A2ACallRecord[] = [];
  const services = {
    recordA2ACall: (record: A2ACallRecord): void => {
      recorded.push(record);
    },
    a2aCallsMade: () => made,
  };
  return { frame: asFixture<FrameSpec>({ step: { idempotencyKey: key }, services }), recorded };
}

/** Runs `work` in the task of `namespace`, whose thread's checkpoint has `writes`; the namespaces read. */
async function inTask(
  namespace: string,
  writes: readonly (readonly [string, string, unknown])[],
  work: () => Promise<void>,
): Promise<readonly unknown[]> {
  const asked: unknown[] = [];
  const saver = {
    getTuple: (config: { readonly configurable: unknown }) => {
      asked.push(config.configurable);
      return Promise.resolve({ pendingWrites: writes });
    },
  };
  const configurable = {
    __pregel_checkpointer: saver,
    checkpoint_ns: namespace,
    thread_id: "run-1",
    tenant_id: "acme",
  };
  await AsyncLocalStorageProviderSingleton.runWithConfig({ configurable }, work);
  return asked;
}

const interruptOf = (...calls: A2ACallRecord[]) => [
  { id: "i-1", value: { pauseId: "p-1", a2aCalls: calls } },
];

describe("#1609: the interrupt of a pause", () => {
  it("carries the pause's id alone when the step called nobody", () => {
    expect(pauseInterruptOf("p-1", stepOf("a").frame)).toEqual({ pauseId: "p-1" });
    expect(pauseInterruptOf("p-1", asFixture<FrameSpec>({}))).toEqual({ pauseId: "p-1" });
  });

  it("carries the calls the step made", () => {
    const call = callOf("a");
    expect(pauseInterruptOf("p-1", stepOf("a", [call]).frame)).toEqual({
      pauseId: "p-1",
      a2aCalls: [call],
    });
  });
});

describe("#1609: a step entered again from its pause", () => {
  it("records the calls of its own key, that its own task wrote", async () => {
    const { frame, recorded } = stepOf("a");
    const writes = [
      ["task-1", "__interrupt__", interruptOf(callOf("other"), callOf("a"))],
      ["task-1", "__resume__", interruptOf(callOf("a"))],
      ["task-2", "__interrupt__", interruptOf(callOf("a"))],
    ] as const;

    const asked = await inTask("desk:task-1", writes, () => recordCallsBeforePause(frame, ASKED));

    expect(recorded).toEqual([callOf("a")]);
    expect(asked).toEqual([{ thread_id: "run-1", tenant_id: "acme", checkpoint_ns: "" }]);
  });

  it("reads the checkpoint of the graph its node is in", async () => {
    const { frame, recorded } = stepOf("a");
    const writes = [["task-2", "__interrupt__", interruptOf(callOf("a"))]] as const;

    const asked = await inTask("desk:task-1|approval:task-2", writes, () =>
      recordCallsBeforePause(frame, ASKED),
    );

    expect(recorded).toHaveLength(1);
    expect(asked).toEqual([
      { thread_id: "run-1", tenant_id: "acme", checkpoint_ns: "desk:task-1" },
    ]);
  });

  it("records nothing of an interrupt without calls, or of a child's marker", async () => {
    const { frame, recorded } = stepOf("a");
    const values = [
      { id: "i-1", value: { pauseId: "p-1" } },
      { id: "i-2", value: { waitingFor: "child" } },
      { id: "i-3" },
    ];
    await inTask("desk:task-1", [["task-1", "__interrupt__", values]], () =>
      recordCallsBeforePause(frame, ASKED),
    );
    expect(recorded).toEqual([]);
  });

  it("reads nothing where no calls are kept, or outside a graph", async () => {
    const frame = asFixture<FrameSpec>({ step: { idempotencyKey: "a" }, services: {} });
    const asked = await inTask("desk:task-1", [], () => recordCallsBeforePause(frame, ASKED));
    expect(asked).toEqual([]);

    const { frame: outside, recorded } = stepOf("a");
    await recordCallsBeforePause(outside, ASKED);
    expect(recorded).toEqual([]);
  });

  it("reads nothing before its channel was asked, and again once its pause is closed", async () => {
    const { frame, recorded } = stepOf("a");
    const writes = [["task-1", "__interrupt__", interruptOf(callOf("a"))]] as const;
    const unsent = { status: PauseStatus.Pending, isSent: false };
    const asked = await inTask("desk:task-1", writes, () => recordCallsBeforePause(frame, unsent));
    expect(asked).toEqual([]);
    expect(recorded).toEqual([]);

    const closed = { status: PauseStatus.Taken, isSent: false };
    await inTask("desk:task-1", writes, () => recordCallsBeforePause(frame, closed));
    expect(recorded).toEqual([callOf("a")]);
  });
});
