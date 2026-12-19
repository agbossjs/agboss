/** #1613: the 40 ms coalescer that writes a run's events to its stream. */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import {
  InMemoryExecutionStreamRepository,
  type ExecutionStreamRepository,
} from "../../src/infrastructure/execution-stream.repository.js";
import { COALESCE_BYTES, COALESCE_WINDOW, StreamRecorder } from "../../src/app/stream-recorder.js";
import { delta, TREE, textOf } from "../../src/testing/contracts/execution-stream-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, ms } from "../../src/units/index.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { asFixture } from "../helpers/as-fixture.js";

const KEY = { tenantId: TREE.tenantId, rootExecutionId: TREE.rootExecutionId };

function world(streams?: ExecutionStreamRepository) {
  const database = new InMemoryDatabase();
  const store = streams ?? new InMemoryExecutionStreamRepository(database);
  const clock = new VirtualClock();
  const warned: string[] = [];
  const log: FrameworkLog = {
    info: () => undefined,
    warn: (code) => warned.push(code),
    error: () => undefined,
  };
  const recorder = new StreamRecorder({
    streams: store,
    clock,
    tree: TREE,
    maxEventsPerTree: 1000,
    retention: hours(1),
    log,
  });
  const stored = async () => (await store.readAfter(KEY, 0, 1000))?.events ?? [];
  return { database, store, clock, recorder, warned, stored };
}

/** The writes the timer started, run to the end (a few turns of the event loop). */
const settled = async (): Promise<void> => {
  for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

const ended = (executionId = TREE.rootExecutionId) => ({
  ...delta(TREE, "x"),
  executionId,
  event: { kind: "execution-ended" as const, status: "finished" as const },
});

describe("StreamRecorder (#1613)", () => {
  it("deltas of one step within 40 ms are one event, written when the window passes", async () => {
    const { recorder, clock, stored } = world();

    recorder.record(delta(TREE, "He"));
    recorder.record(delta(TREE, "llo"));
    expect(await stored()).toEqual([]);
    await clock.advance(COALESCE_WINDOW);
    await settled();

    expect((await stored()).map(textOf)).toEqual(["Hello"]);
  });

  it("a window cut short by another event does not cut the next window short", async () => {
    const { recorder, clock, stored } = world();

    recorder.record(delta(TREE, "a"));
    recorder.record(ended("child-1"));
    recorder.record(delta(TREE, "b"));
    await settled();

    expect((await stored()).map((event) => event.event.kind)).toEqual([
      "text-delta",
      "execution-ended",
    ]);
    await clock.advance(COALESCE_WINDOW);
    await settled();
    expect((await stored()).map((event) => event.event.kind)).toEqual([
      "text-delta",
      "execution-ended",
      "text-delta",
    ]);
  });

  it("a delta of another step starts another event", async () => {
    const { recorder, stored } = world();
    const other = delta(TREE, "b");
    const step = { agent: "other", visit: 1, branch: "b", attempt: 1 };

    recorder.record(delta(TREE, "a"));
    recorder.record({ ...other, event: { kind: "text-delta", step, delta: "b" } });
    await recorder.flush();

    expect((await stored()).map(textOf)).toEqual(["a", "b"]);
  });

  it("deltas of one step but another execution (a child) are not joined", async () => {
    const { recorder, stored } = world();

    recorder.record(delta(TREE, "a"));
    recorder.record({ ...delta(TREE, "b"), executionId: "child-1", parentExecutionId: "root-1" });
    await recorder.flush();

    expect(await stored()).toHaveLength(2);
  });

  it("a delta that would take an event past 4096 bytes starts a new one; multi-byte text is counted in bytes", async () => {
    const { recorder, stored } = world();
    const half = "я".repeat(COALESCE_BYTES / 4);

    recorder.record(delta(TREE, half));
    recorder.record(delta(TREE, half));
    recorder.record(delta(TREE, "x"));
    await recorder.flush();

    const texts = (await stored()).map(textOf);
    expect(texts).toEqual([half + half, "x"]);
    expect(Buffer.byteLength(texts[0] ?? "")).toBe(COALESCE_BYTES);
  });

  it("any other event writes at once, after the text before it, in one batch", async () => {
    const { recorder, stored } = world();
    const tool = {
      ...delta(TREE, ""),
      event: {
        kind: "tool-call" as const,
        step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
        tool: "search",
      },
    };

    recorder.record(delta(TREE, "one"));
    recorder.record(tool);
    await recorder.flush();

    expect((await stored()).map(({ sequence, event }) => [sequence, event.kind])).toEqual([
      [1, "text-delta"],
      [2, "tool-call"],
    ]);
  });

  it("the root's end closes the stream when it is written in one batch with the text before it", async () => {
    const { recorder, store } = world();

    recorder.record(delta(TREE, "last words"));
    recorder.record(ended());
    await recorder.flush();

    expect((await store.readAfter(KEY, 0, 10))?.isTerminal).toBe(true);
  });

  it("the root's end closes the stream and sets its expiry from the retention; a child's end does not", async () => {
    const { recorder, store, clock } = world();

    recorder.record(ended("child-1"));
    await recorder.flush();
    expect((await store.readAfter(KEY, 0, 10))?.isTerminal).toBe(false);
    recorder.record(ended());
    await recorder.flush();

    expect((await store.readAfter(KEY, 0, 10))?.isTerminal).toBe(true);
    await clock.advance(hours(2));
    expect(await store.deleteExpired(clock.now(), () => Promise.resolve(true))).toBe(1);
  });

  it("a store that fails is a warning said once, and what follows is still tried; the run never sees it", async () => {
    const failing = asFixture<ExecutionStreamRepository>({
      appendBatch: () => Promise.reject(new Error("disk full")),
    });
    const { recorder, warned } = world(failing);

    recorder.record(ended("child-1"));
    await recorder.flush();
    recorder.record(ended("child-2"));
    await recorder.flush();

    expect(warned).toEqual(["stream.persist-failed"]);
  });

  it("an erased tree is no failure: nothing is warned, and nothing more is written", async () => {
    const { recorder, database, warned, stored } = world();
    recorder.record(delta(TREE, "before"));
    await recorder.flush();
    database.treeFences.set(
      treeKeyOf(TREE.tenantId, TREE.rootExecutionId),
      asFixture({ erasedAt: 1 }),
    );

    recorder.record(ended("child-1"));
    await recorder.flush();
    recorder.record(delta(TREE, "late"));
    await recorder.flush();

    expect(warned).toEqual([]);
    await expect(stored()).rejects.toBeInstanceOf(ExecutionError.Erased);
  });

  it("writes are in order: a slow write holds the next, whatever the clock does", async () => {
    const calls: string[] = [];
    let release: () => void = () => undefined;
    const slow = asFixture<ExecutionStreamRepository>({
      appendBatch: async (_tree: unknown, events: readonly { event: { kind: string } }[]) => {
        calls.push(events.map((event) => event.event.kind).join("+"));
        if (calls.length === 1) await new Promise<void>((resolve) => (release = resolve));
        return calls.length;
      },
    });
    const { recorder } = world(slow);

    recorder.record(ended("child-1"));
    recorder.record(ended("child-2"));
    await settled();
    expect(calls).toEqual(["execution-ended"]);
    release();
    await recorder.flush();

    expect(calls).toEqual(["execution-ended", "execution-ended"]);
  });

  it("a flush with nothing held writes nothing", async () => {
    const { recorder, stored } = world();

    await recorder.flush();

    expect(await stored()).toEqual([]);
  });

  it("the window is 40 ms on the clock: not yet written at 39", async () => {
    const { recorder, clock, stored } = world();
    recorder.record(delta(TREE, "a"));

    await clock.advance(ms(39));
    expect(await stored()).toEqual([]);
    await clock.advance(ms(1));
    await settled();

    expect((await stored()).map(textOf)).toEqual(["a"]);
  });
});

/** A clock that counts the waits it was asked for. */
class CountingClock extends VirtualClock {
  sleeps = 0;
  override sleep(delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal): Promise<void> {
    this.sleeps += 1;
    return super.sleep(delay, signal);
  }
}

/** A store that counts the writes it was given. */
class CountingStore extends InMemoryExecutionStreamRepository {
  batches = 0;
  override appendBatch(
    ...args: Parameters<InMemoryExecutionStreamRepository["appendBatch"]>
  ): Promise<number> {
    this.batches += 1;
    return super.appendBatch(...args);
  }
}

function counted(log?: FrameworkLog) {
  const database = new InMemoryDatabase();
  const store = new CountingStore(database);
  const clock = new CountingClock();
  const recorder = new StreamRecorder({
    streams: store,
    clock,
    tree: TREE,
    maxEventsPerTree: 1000,
    retention: hours(1),
    log,
  });
  return { database, store, clock, recorder };
}

describe("the recorder's windows, ends and failures (#1613)", () => {
  it("one window has one timer, however many events of other steps open and close it", async () => {
    const { recorder, clock } = counted();
    const other = (text: string) => ({
      ...delta(TREE, text),
      event: {
        kind: "text-delta" as const,
        step: { agent: "b", visit: 1, branch: "b", attempt: 1 },
        delta: text,
      },
    });

    recorder.record(delta(TREE, "a"));
    recorder.record(other("b"));
    recorder.record(delta(TREE, "c"));

    expect(clock.sleeps).toBe(1);
  });

  it("a window flushed by hand does not flush the next one early: the old timer is gone with its write", async () => {
    const { recorder, clock, store } = counted();
    recorder.record(delta(TREE, "first"));
    await recorder.flush();

    recorder.record(delta(TREE, "second"));
    await settled();

    expect((await store.readAfter(KEY, 0, 10))?.events.map(textOf)).toEqual(["first"]);
    await clock.advance(COALESCE_WINDOW);
    await settled();
    expect((await store.readAfter(KEY, 0, 10))?.events.map(textOf)).toEqual(["first", "second"]);
  });

  it("only a batch that holds the root's end closes the stream; a text-only batch and a child's end do not", async () => {
    const { recorder, store } = counted();
    const tool = {
      ...delta(TREE, ""),
      event: {
        kind: "tool-call" as const,
        step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
        tool: "t",
      },
    };

    recorder.record(delta(TREE, "text"));
    await recorder.flush();
    expect((await store.readAfter(KEY, 0, 10))?.isTerminal).toBe(false);
    recorder.record(tool);
    recorder.record(ended());
    await recorder.flush();

    expect((await store.readAfter(KEY, 0, 10))?.isTerminal).toBe(true);
  });

  it("an erased tree is written to no more: nothing is asked of the store after the first refusal", async () => {
    const { recorder, store, database } = counted();
    database.treeFences.set(
      treeKeyOf(TREE.tenantId, TREE.rootExecutionId),
      asFixture({ erasedAt: 1 }),
    );

    recorder.record(ended("child-1"));
    await recorder.flush();
    recorder.record(ended("child-2"));
    recorder.record(delta(TREE, "late"));
    await recorder.flush();

    expect(store.batches).toBe(1);
  });

  it("a failed write is told by its error's name, with the run's ids; a recorder with no log still goes on", async () => {
    const told: { code: string; message: string; subject: unknown }[] = [];
    const log: FrameworkLog = {
      info: () => undefined,
      warn: (code, message, subject) => told.push({ code, message, subject }),
      error: () => undefined,
    };
    const failing = asFixture<ExecutionStreamRepository>({
      appendBatch: () => Promise.reject(new TypeError("full")),
    });
    const speaking = new StreamRecorder({
      streams: failing,
      clock: new VirtualClock(),
      tree: TREE,
      maxEventsPerTree: 10,
      retention: hours(1),
      log,
    });
    const silent = new StreamRecorder({
      streams: failing,
      clock: new VirtualClock(),
      tree: TREE,
      maxEventsPerTree: 10,
      retention: hours(1),
    });

    speaking.record(ended("child-1"));
    await speaking.flush();
    silent.record(ended("child-1"));
    await silent.flush();

    expect(told).toHaveLength(1);
    expect(told[0]?.code).toBe("stream.persist-failed");
    expect(told[0]?.message).toContain("TypeError");
    expect(told[0]?.message).toContain("said once per run");
    expect(told[0]?.subject).toEqual({ executionId: "root-1", tenantId: "default" });
  });
});
