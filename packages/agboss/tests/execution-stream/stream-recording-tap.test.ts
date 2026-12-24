/** #1613: the tap that gives a run's text and tool calls to the recording of its tree, in order, masked, and never without the tree's identity. */
import { describe, expect, it, vi } from "vitest";
import type { RecordedTree } from "../../src/app/stream-recorder.js";
import { BUFFER_LIMIT, StreamRecording } from "../../src/app/stream-recording.js";
import { ResumeReason } from "../../src/core/observability.js";
import { StreamRetention } from "../../src/application/retention.js";
import { StreamDiscardReason } from "../../src/run/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  InMemoryExecutionStreamRepository,
  type ExecutionStreamAppendOptions,
  type ExecutionStreamTreeKey,
  type SequencedExecutionEvent,
} from "../../src/infrastructure/execution-stream.repository.js";

/** The in-memory store that remembers whose tree each batch was written for. */
class SpyStore extends InMemoryExecutionStreamRepository {
  readonly written: ExecutionStreamTreeKey[] = [];

  override appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number> {
    this.written.push(tree);
    return super.appendBatch(tree, events, options);
  }
}
import type { FrameworkLog, LogSubject } from "../../src/infrastructure/logger.js";
import { NO_OBSERVABILITY_MASK, type ObservabilityMask } from "../../src/pii/observability-mask.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, ms, type Milliseconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE: RecordedTree = {
  tenantId: "t",
  rootExecutionId: "root-1",
  threadId: "th1",
  workflow: "desk",
};
const STEP = { agent: "a", visit: 1, branch: "root-1", attempt: 1 };
const KEY = { tenantId: "t", rootExecutionId: "root-1" };

const settle = async (): Promise<void> => {
  for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

interface Options {
  readonly retention?: Milliseconds | StreamRetention;
  readonly identityOf?: (tree: RecordedTree) => Promise<{ threadId?: string; ownerId?: string }>;
  readonly max?: number;
}

function world(options: Options = {}) {
  const database = new InMemoryDatabase();
  const store = new SpyStore(database);
  const clock = new VirtualClock();
  const warned: { code: string; message: string; subject: LogSubject | undefined }[] = [];
  const log: FrameworkLog = {
    info: () => undefined,
    warn: (code, message, subject) => warned.push({ code, message, subject }),
    error: () => undefined,
  };
  const asked: RecordedTree[] = [];
  const recording = new StreamRecording({
    streams: store,
    clock,
    log,
    retention: options.retention ?? hours(1),
    maxEventsPerTree: options.max ?? 10_000,
    identityOf:
      options.identityOf ??
      ((tree) => {
        asked.push(tree);
        return Promise.resolve({ threadId: "th-known", ownerId: "u1" });
      }),
  });
  const read = async () => (await store.readAfter(KEY, 0, 10_000))?.events ?? [];
  return { store, clock, warned, asked, recording, read };
}

describe("the recording of a tree: when it keeps and lets go (#1613)", () => {
  it("a stream kept until the tree ends is due as the tree ends; one kept for an hour is not due before it", async () => {
    const short = world({ retention: StreamRetention.WhenTreeEnds });
    const long = world({ retention: hours(1) });
    for (const one of [short, long]) {
      const recorder = await one.recording.recorderOf(TREE);
      recorder.record({
        at: "x",
        tenantId: "t",
        rootExecutionId: "root-1",
        executionId: "root-1",
        workflow: "w",
        event: { kind: "execution-ended", status: "finished" },
      });
      await recorder.flush();
      await one.clock.advance(ms(1));
    }

    expect(await short.store.deleteExpired(short.clock.now(), () => Promise.resolve(true))).toBe(1);
    expect(await long.store.deleteExpired(long.clock.now(), () => Promise.resolve(true))).toBe(0);
  });

  it("a stream kept until the tree ends is due at the instant it ended, not before and not never", async () => {
    const { recording, store, clock } = world({ retention: StreamRetention.WhenTreeEnds });
    const recorder = await recording.recorderOf(TREE);
    recorder.record({
      at: "x",
      tenantId: "t",
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: "w",
      event: { kind: "execution-ended", status: "finished" },
    });
    await recorder.flush();

    expect(await store.deleteExpired(clock.now(), () => Promise.resolve(true))).toBe(0);
    await clock.advance(ms(1));
    expect(await store.deleteExpired(clock.now(), () => Promise.resolve(true))).toBe(1);
  });

  it("the thread the tree's own event names is the stream's; the records' answer is asked only when it names none", async () => {
    const { recording, store, asked } = world();

    await (await recording.recorderOf(TREE)).flush();
    const own = await recording.recorderOf({ ...TREE, rootExecutionId: "root-2" });
    own.record({
      at: "x",
      tenantId: "t",
      rootExecutionId: "root-2",
      executionId: "root-2",
      workflow: "w",
      event: { kind: "execution-resumed", reason: ResumeReason.Answered },
    });
    await own.flush();
    const unnamed = await recording.recorderOf({
      ...TREE,
      rootExecutionId: "root-3",
      threadId: "",
    });
    unnamed.record({
      at: "x",
      tenantId: "t",
      rootExecutionId: "root-3",
      executionId: "root-3",
      workflow: "w",
      event: { kind: "execution-resumed", reason: ResumeReason.Answered },
    });
    await unnamed.flush();

    expect(asked).toHaveLength(3);
    expect(store.written).toEqual([
      { tenantId: "t", rootExecutionId: "root-2", threadId: "th1", ownerId: "u1" },
      { tenantId: "t", rootExecutionId: "root-3", threadId: "th-known", ownerId: "u1" },
    ]);
  });

  it("every failure to read the identity is told once per tree, by its tenant and root, naming that nothing is written", async () => {
    const { recording, warned } = world({ identityOf: () => Promise.reject(new Error("down")) });

    await expect(recording.recorderOf(TREE)).rejects.toThrow("down");
    await expect(recording.recorderOf(TREE)).rejects.toThrow("down");
    await expect(recording.recorderOf({ ...TREE, rootExecutionId: "root-2" })).rejects.toThrow(
      "down",
    );

    expect(warned.map((one) => [one.code, one.subject])).toEqual([
      ["stream.persist-failed", { executionId: "root-1", tenantId: "t" }],
      ["stream.persist-failed", { executionId: "root-2", tenantId: "t" }],
    ]);
    expect(warned[0]?.message).toContain("Error");
    expect(warned[0]?.message).toContain("not recorded");
  });

  it("a thread the records do not name is no thread: the identity is tried again and then refused", async () => {
    let asked = 0;
    const { recording } = world({
      identityOf: () => {
        asked += 1;
        return Promise.resolve({ threadId: "" });
      },
    });

    await expect(recording.recorderOf({ ...TREE, threadId: "" })).rejects.toThrow(
      "the thread of the tree is not known",
    );

    expect(asked).toBe(3);
  });

  it("closing a tree writes what it holds and lets its recorder go: the next event asks again", async () => {
    const { recording, read, asked } = world();
    const recorder = await recording.recorderOf(TREE);
    recorder.record({
      at: "x",
      tenantId: "t",
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: "w",
      event: { kind: "tool-call", step: STEP, tool: "t" },
    });

    await recording.closed(TREE);

    expect((await read()).map((event) => event.event.kind)).toEqual(["tool-call"]);
    await recording.recorderOf(TREE);
    expect(asked).toHaveLength(2);
    await recording.closed({ ...TREE, rootExecutionId: "nobody" });
  });
});

describe("the tap of a run (#1613)", () => {
  it("the execution of an event is its step's branch without a launch's item", async () => {
    const { recording, read } = world();
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);

    tap.toolCall({ ...STEP, branch: "child-1:3" }, "a");
    tap.toolCall({ ...STEP, branch: "child-2" }, "b");
    await settle();
    await recording.closed(TREE);

    expect((await read()).map((event) => event.executionId)).toEqual(["child-1", "child-2"]);
  });

  it("while the identity is being read the tap asks once, however many events wait; they are written, in order, when it is known", async () => {
    let release: (value: { threadId: string }) => void = () => undefined;
    let asked = 0;
    const { recording, read } = world({
      identityOf: () => {
        asked += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const recorderOf = vi.spyOn(recording, "recorderOf");
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);

    for (const tool of ["a", "b", "c"]) tap.toolCall(STEP, tool);
    await settle();
    expect(asked).toBe(1);
    expect(recorderOf).toHaveBeenCalledTimes(1);
    expect(await read()).toEqual([]);
    release({ threadId: "th1" });
    await settle();
    await recording.closed(TREE);

    expect((await read()).map((event) => (event.event as { tool: string }).tool)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("the events that wait for an identity are kept up to a limit, the rest dropped", async () => {
    let release: (value: { threadId: string }) => void = () => undefined;
    const { recording, read } = world({
      max: 100_000,
      identityOf: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);

    for (let at = 0; at < BUFFER_LIMIT + 5; at += 1) tap.toolCall(STEP, String(at));
    await settle();
    release({ threadId: "th1" });
    await settle();
    await recording.closed(TREE);

    const tools = (await read()).map((event) => (event.event as { tool: string }).tool);
    expect(tools).toHaveLength(BUFFER_LIMIT);
    expect(tools.at(-1)).toBe(String(BUFFER_LIMIT - 1));
  });

  it("a model call's text is recorded as it is said; ending it flushes what waited; a retraction follows only text that was recorded", async () => {
    const { recording, read } = world();
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);
    const spoken = tap.attempt(STEP, false);
    const silent = tap.attempt({ ...STEP, attempt: 2 }, false);

    spoken.push("Hel");
    spoken.push("lo");
    spoken.end();
    spoken.discard(StreamDiscardReason.Failed);
    silent.discard(StreamDiscardReason.Failed);
    await settle();
    await recording.closed(TREE);

    expect((await read()).map((event) => event.event)).toEqual([
      { kind: "text-delta", step: STEP, delta: "Hello" },
      { kind: "discarded", step: STEP, reason: StreamDiscardReason.Failed },
    ]);
  });

  it("a held answer is written once, when it is released as the checks read it; releasing nothing writes nothing", async () => {
    const { recording, read } = world();
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);
    const held = tap.attempt(STEP, true);
    const none = tap.attempt({ ...STEP, attempt: 2 }, true);

    held.push("raw tokens");
    none.push("never");
    held.release("the answer");
    none.release(undefined);
    await settle();
    await recording.closed(TREE);

    expect((await read()).map((event) => event.event)).toEqual([
      { kind: "text-delta", step: STEP, delta: "the answer" },
    ]);
  });

  it("what a project's detector is still asked about is written before the tool call after it", async () => {
    const { recording, read } = world();
    let answer: (text: string) => void = () => undefined;
    const slow = asFixture<ObservabilityMask>({
      isSyncOnly: false,
      text: (text: string) => text,
      value: () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    });
    const tap = recording.tapOf(TREE, slow);
    const attempt = tap.attempt(STEP, false);

    attempt.push("One sentence. ");
    attempt.end();
    tap.toolCall(STEP, "after");
    await settle();
    expect(await read()).toEqual([]);
    answer("masked sentence. ");
    await settle();
    await recording.closed(TREE);

    expect((await read()).map((event) => event.event.kind)).toEqual(["text-delta", "tool-call"]);
  });
});

class CountingRecording extends StreamRecording {
  calls = 0;
  override recorderOf(tree: RecordedTree): ReturnType<StreamRecording["recorderOf"]> {
    this.calls += 1;
    return super.recorderOf(tree);
  }
}

describe("the tap's connection, retraction and held answer (#1613)", () => {
  const countingRecording = () =>
    new CountingRecording({
      streams: new InMemoryExecutionStreamRepository(new InMemoryDatabase()),
      clock: new VirtualClock(),
      retention: hours(1),
      maxEventsPerTree: 100,
      identityOf: () => Promise.resolve({ threadId: "th1" }),
    });

  it("a tap asks for its tree's recorder when it is made, and once while it waits and once it has it", async () => {
    const recording = countingRecording();
    const tap = recording.tapOf(TREE, NO_OBSERVABILITY_MASK);
    expect(recording.calls).toBe(1);

    tap.toolCall(STEP, "a");
    tap.toolCall(STEP, "b");
    await settle();
    tap.toolCall(STEP, "c");
    await settle();

    expect(recording.calls).toBe(1);
  });

  it("a recording with no log tells nothing and fails nothing when a tree's identity cannot be read", async () => {
    const recording = new StreamRecording({
      streams: new InMemoryExecutionStreamRepository(new InMemoryDatabase()),
      clock: new VirtualClock(),
      retention: hours(1),
      maxEventsPerTree: 100,
      identityOf: () => Promise.reject(new Error("down")),
    });

    await expect(recording.recorderOf(TREE)).rejects.toThrow("down");
  });

  it("a retraction while the project's detector is asked drops what it answers: no text, no retraction after it", async () => {
    const { recording, read } = world();
    let answer: (text: string) => void = () => undefined;
    const slow = asFixture<ObservabilityMask>({
      isSyncOnly: false,
      text: (text: string) => text,
      value: () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    });
    const attempt = recording.tapOf(TREE, slow).attempt(STEP, false);

    attempt.push("A sentence. ");
    attempt.end();
    await settle();
    attempt.discard(StreamDiscardReason.Failed);
    answer("masked. ");
    await settle();
    await recording.closed(TREE);

    expect(await read()).toEqual([]);
  });

  it("a held answer that the detector is still asked about is written before the tool call after it", async () => {
    const { recording, read } = world();
    let answer: (text: string) => void = () => undefined;
    const slow = asFixture<ObservabilityMask>({
      isSyncOnly: false,
      text: (text: string) => text,
      value: () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    });
    const tap = recording.tapOf(TREE, slow);
    const held = tap.attempt(STEP, true);

    held.push("raw");
    held.release("the answer");
    tap.toolCall(STEP, "after");
    await settle();
    expect(await read()).toEqual([]);
    answer("masked answer");
    await settle();
    await recording.closed(TREE);

    expect((await read()).map((event) => event.event.kind)).toEqual(["text-delta", "tool-call"]);
  });
});
