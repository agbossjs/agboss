/**
 * Review 0.1.4 C1: the sliding window counts the Turns a memory reads (answered or written, with a reply), so a burst of
 * failed or guarded runs never pushes the real conversation out of the thread.
 */
import { describe, expect, it } from "vitest";
import { usd } from "../../src/units/index.js";
import { createSqliteTurnStore, type NewTurn, type TurnStatus } from "../../src/turns/index.js";

const turn = (threadId: string, task: string, status: TurnStatus, replyWith = ""): NewTurn => ({
  runId: `run-${task}`,
  threadId,
  tenantId: "default",
  workflow: "b",
  task,
  replyWith,
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "p",
  modelVersion: "m",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

async function threadWith(rows: readonly (readonly [TurnStatus, string?])[]) {
  const store = createSqliteTurnStore(":memory:", () => new Date());
  const thread = await store.createThread({ workflow: "b", tenantId: "default" });
  for (const [index, [status, reply]] of rows.entries())
    await store.append(turn(thread, `t${String(index + 1)}`, status, reply));
  const tasks = async (): Promise<string[]> =>
    (await store.lastTurns("default", thread, 100)).map(({ task }) => task);
  return { store, thread, tasks };
}

const A = ["answered", "ok"] as const;
const F = ["failed"] as const;

describe("C1: the window counts the Turns memory reads", () => {
  it("a burst of failed runs after the real turns leaves the real turns", async () => {
    const { store, thread, tasks } = await threadWith([A, A, F, F, F, F]);

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 4 }]);

    expect(await tasks()).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
  });

  it("the failed rows are bounded too: only the newest maxTurns of them stay once the turns are older", async () => {
    const { store, thread, tasks } = await threadWith([A, A, F, F, F, F, F, F]);

    const { removed } = await store.pruneThreadTurns("default", thread, [{ maxTurns: 2 }]);

    expect(removed).toBe(4);
    expect(await tasks()).toEqual(["t1", "t2", "t7", "t8"]);
  });

  it("answered turns beyond the window go, the failed ones older than the cut with them", async () => {
    const { store, thread, tasks } = await threadWith([A, F, A, A, A, F]);

    const { removed } = await store.pruneThreadTurns("default", thread, [{ maxTurns: 2 }]);

    expect(removed).toBe(3);
    expect(await tasks()).toEqual(["t4", "t5", "t6"]);
  });

  it("an answered record with no reply is no turn: it does not count", async () => {
    const { store, thread, tasks } = await threadWith([A, A, ["answered", ""], ["answered", ""]]);

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 2 }]);

    expect(await tasks()).toEqual(["t1", "t2", "t3", "t4"]);
  });
});
