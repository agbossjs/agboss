/**
 * #1613 AC2: the recording of a tree never writes a row without the tree's thread and owner — an erasure of the owner or of the
 * thread finds a row by them (and by its root). When they cannot be read, nothing is written and it is told once; the next event
 * asks again; a tree erased meanwhile takes no late write.
 */
import { describe, expect, it } from "vitest";
import type { RecordedTree } from "../../src/app/stream-recorder.js";
import { StreamRecording } from "../../src/app/stream-recording.js";
import { ResumeReason } from "../../src/core/observability.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import {
  InMemoryExecutionStreamRepository,
  type ExecutionStreamRepository,
  type ExecutionStreamTreeKey,
} from "../../src/infrastructure/execution-stream.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { NO_OBSERVABILITY_MASK } from "../../src/pii/observability-mask.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE: RecordedTree = {
  tenantId: "t",
  rootExecutionId: "root-1",
  threadId: "th1",
  workflow: "desk-workflow",
};
const STEP = { agent: "a", visit: 1, branch: "root-1", attempt: 1 };
const KEY = { tenantId: "t", rootExecutionId: "root-1" };

function world(failures: { count: number }) {
  const database = new InMemoryDatabase();
  const inner = new InMemoryExecutionStreamRepository(database);
  const written: ExecutionStreamTreeKey[] = [];
  const streams: ExecutionStreamRepository = asFixture<ExecutionStreamRepository>({
    appendBatch: async (tree: ExecutionStreamTreeKey, ...rest: [never, never]) => {
      written.push(tree);
      return inner.appendBatch(tree, ...rest);
    },
    readAfter: inner.readAfter.bind(inner),
  });
  const warned: string[] = [];
  const log: FrameworkLog = {
    info: () => undefined,
    warn: (code) => warned.push(code),
    error: () => undefined,
  };
  const asked: RecordedTree[] = [];
  const recording = new StreamRecording({
    streams,
    clock: new VirtualClock(),
    log,
    retention: hours(1),
    maxEventsPerTree: 100,
    identityOf: (tree) => {
      asked.push(tree);
      if (failures.count > 0) {
        failures.count -= 1;
        return Promise.reject(new Error("the records are down"));
      }
      return Promise.resolve({
        threadId: tree.threadId === "" ? "th1" : tree.threadId,
        ownerId: "u1",
      });
    },
  });
  return { database, inner, written, warned, asked, recording };
}

const settle = async (): Promise<void> => {
  for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe("the recording of a tree (#1613 AC2)", () => {
  it("a tree whose identity cannot be read writes nothing, tells it once, and asks again at the next event", async () => {
    const { recording, written, warned, asked, inner } = world({ count: 3 });
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);

    tap.toolCall(STEP, "first");
    await settle();
    expect(written).toEqual([]);
    expect(await inner.readAfter(KEY, 0, 10)).toBeUndefined();
    expect(warned).toEqual(["stream.persist-failed"]);
    expect(asked).toHaveLength(3);

    tap.toolCall(STEP, "second");
    tap.toolCall(STEP, "third");
    await settle();
    (await recording.recorderOf(TREE)).record({
      at: "2026-12-01T09:00:00.000Z",
      tenantId: "t",
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: "desk-workflow",
      event: { kind: "execution-resumed", reason: ResumeReason.Answered },
    });
    await recording.closed(TREE);

    // the events that waited are written once the identity is known, never without it
    const slice = await inner.readAfter(KEY, 0, 10);
    expect(slice?.events.map((event) => event.event.kind)).toEqual([
      "tool-call",
      "tool-call",
      "tool-call",
      "execution-resumed",
    ]);
    expect(warned).toEqual(["stream.persist-failed"]);
  });

  it("every row is written with the thread and the owner of its tree, a lease takeover's tree too (it names no thread)", async () => {
    const { recording, written } = world({ count: 0 });

    const own = await recording.recorderOf(TREE);
    const takeover = await recording.recorderOf({
      ...TREE,
      rootExecutionId: "root-2",
      threadId: "",
      workflow: "",
    });
    for (const recorder of [own, takeover])
      recorder.record({
        at: "2026-12-01T09:00:00.000Z",
        tenantId: "t",
        rootExecutionId: "root-x",
        executionId: "x",
        workflow: "",
        event: { kind: "tool-call", step: STEP, tool: "t" },
      });
    await own.flush();
    await takeover.flush();

    expect(written).toEqual([
      { tenantId: "t", rootExecutionId: "root-1", threadId: "th1", ownerId: "u1" },
      { tenantId: "t", rootExecutionId: "root-2", threadId: "th1", ownerId: "u1" },
    ]);
  });

  it("a tree whose thread stays unknown is never written with an empty one", async () => {
    const { recording, written, warned } = world({ count: 0 });
    const unknown = new StreamRecording({
      streams: asFixture<ExecutionStreamRepository>({}),
      clock: new VirtualClock(),
      log: { info: () => undefined, warn: (code) => warned.push(code), error: () => undefined },
      retention: hours(1),
      maxEventsPerTree: 100,
      identityOf: () => Promise.resolve({}),
    });

    await expect(unknown.recorderOf({ ...TREE, threadId: "" })).rejects.toThrow("thread");

    expect(written).toEqual([]);
    expect(warned).toEqual(["stream.persist-failed"]);
    expect(recording).toBeDefined();
  });

  it("a tree erased meanwhile takes no late write: the recorder stops without a warning, nothing is readable", async () => {
    const { recording, database, warned, inner } = world({ count: 0 });
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);
    tap.toolCall(STEP, "before");
    await settle();
    await recording.closed(TREE);
    database.treeFences.set(treeKeyOf("t", "root-1"), asFixture({ erasedAt: 1 }));

    tap.toolCall(STEP, "late");
    await settle();
    await recording.closed(TREE);

    expect(warned).toEqual([]);
    await expect(inner.readAfter(KEY, 0, 10)).rejects.toBeInstanceOf(ExecutionError.Erased);
  });
});
