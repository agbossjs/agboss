/** #1613 AC1, AC3: the edges of the reader of a stream: its refusals' words, the waits, the pages and the views. */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import {
  watchedExecution,
  WATCH_POLL,
  type WatchedIdentity,
  type WatchRequest,
} from "../../src/app/watch-execution.js";
import { clientEventOf, viewedEventOf } from "../../src/app/execution-stream-view.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  InMemoryExecutionStreamRepository,
  type ExecutionStreamRepository,
  type ExecutionTimelineEvent,
  type SequencedExecutionEvent,
} from "../../src/infrastructure/execution-stream.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { capped, delta, TREE } from "../../src/testing/contracts/execution-stream-data.js";
import { ms } from "../../src/units/index.js";
import type { StepRecord } from "../../src/flow/context/execution-context.js";
import { ToolCallStatus } from "../../src/flow/runtime/tool-calls.js";
import { ResumeReason, SteerOutcome } from "../../src/core/observability.js";
import { StreamDiscardReason } from "../../src/run/types.js";
import {
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE_ID = { tenantId: TREE.tenantId, rootExecutionId: TREE.rootExecutionId };
const ROOMY = capped(10_000);

class WatchedClock extends VirtualClock {
  readonly signals: (AbortSignal | undefined)[] = [];
  override sleep(delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal): Promise<void> {
    this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

function world(identity: WatchedIdentity | "unknown" = { ownerId: "u1" }) {
  const database = new InMemoryDatabase();
  const streams = new InMemoryExecutionStreamRepository(database);
  const clock = new WatchedClock();
  const state: { identity: WatchedIdentity | undefined; asked: number } = {
    identity: identity === "unknown" ? undefined : identity,
    asked: 0,
  };
  const watch = (
    request: Partial<WatchRequest> = {},
    over: Partial<{ streams: ExecutionStreamRepository }> = {},
  ) =>
    watchedExecution(
      {
        streams: over.streams ?? streams,
        clock,
        identityOf: () => {
          state.asked += 1;
          return Promise.resolve(state.identity);
        },
      },
      { tree: TREE_ID, afterSequence: 0, view: "operator", isFollowing: true, ...request },
    );
  return { streams, clock, state, watch };
}

const tick = async (): Promise<void> => {
  for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};
const drain = async (events: AsyncIterable<SequencedExecutionEvent>) => {
  const seen: SequencedExecutionEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
};
const many = (count: number) =>
  Array.from({ length: count }, (_, at) => delta(TREE, `t${String(at)}`, at % 50));

describe("the reader of a stream: its refusals and its waits (#1613)", () => {
  it("a refusal says whose execution it is about, and carries it as a detail", async () => {
    const owned = world({ ownerId: "u1" });
    const unknown = world("unknown");

    const mismatch = await drain(owned.watch({ view: "client", ownerId: "u2" })).catch(
      (error: unknown) => error,
    );
    const missing = await drain(unknown.watch()).catch((error: unknown) => error);

    expect(mismatch).toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    expect(mismatch).toMatchObject({
      message: "Execution root-1 belongs to another owner",
      details: { execution: "root-1" },
    });
    expect(missing).toBeInstanceOf(ExecutionError.UnknownExecution);
    expect(missing).toMatchObject({
      message: "Execution root-1 is unknown to tenant default",
      details: { execution: "root-1" },
    });
  });

  it("a client of a thread that has no owner may name one", async () => {
    const { streams, watch } = world({});
    await streams.appendBatch(TREE, many(1), { ...ROOMY, isTerminal: true });

    expect(await drain(watch({ view: "client", ownerId: "anyone" }))).toHaveLength(1);
  });

  it("a root the records knew when the watch began stays known: it is not asked again while its worker is awaited", async () => {
    const { streams, clock, state, watch } = world({ ownerId: "u1" });
    const reading = drain(watch());
    await tick();
    state.identity = undefined;

    await clock.advance(WATCH_POLL);
    await tick();
    await streams.appendBatch(TREE, many(1), { ...ROOMY, isTerminal: true });
    await clock.advance(WATCH_POLL);

    expect(await reading).toHaveLength(1);
  });

  it("an expired cursor is told with the workflow of the events that follow it, in the tree's tenant and root", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, many(100), capped(50, { isTerminal: true }));

    const [expired] = await drain(watch({ afterSequence: 10 }));

    expect(expired).toMatchObject({
      sequence: 50,
      tenantId: "default",
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: "desk-workflow",
      at: new Date("2026-01-05T09:00:00.000Z").toISOString(),
    });
  });

  it("a store that says a cursor expired and has no event after it is a store that is wrong: the watch says so and never spins", async () => {
    const { watch } = world();
    const trimmed = asFixture<ExecutionStreamRepository>({
      readAfter: () =>
        Promise.resolve({
          events: [],
          firstAvailableSequence: 51,
          lastSequence: 60,
          isTerminal: true,
        }),
    });

    await expect(drain(watch({ afterSequence: 10 }, { streams: trimmed }))).rejects.toThrow(
      "a stream whose cursor expired has an event after it",
    );
  });

  it("the expiry is told once, however many pages follow; a stream of several pages is read in one go, no poll between", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, many(900), capped(500, { isTerminal: true }));

    const seen = await drain(watch({ afterSequence: 10, isFollowing: false }));

    expect(seen.filter((event) => event.event.kind === "cursor-expired")).toHaveLength(1);
    expect(seen).toHaveLength(501);
    expect(seen.slice(1).map((event) => event.sequence)).toEqual(
      Array.from({ length: 500 }, (_, at) => 401 + at),
    );
  });

  it("a watch that is caught up and not at the end waits; a store's wake-up, however often, wakes it with no poll", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, many(1), ROOMY);
    const seen: number[] = [];
    const reading = (async () => {
      for await (const event of watch()) seen.push(event.sequence);
    })();
    await tick();

    await streams.appendBatch(TREE, many(1), ROOMY);
    await tick();
    await streams.appendBatch(TREE, many(1), ROOMY);
    await tick();
    expect(seen).toEqual([1, 2, 3]);
    await streams.appendBatch(TREE, [], { ...ROOMY, isTerminal: true });

    await reading;
  });

  it("a wake-up that brings no move is not heard again before the poll: the store is read once per wake, never in a loop", async () => {
    const { streams, clock, watch } = world();
    await streams.appendBatch(TREE, many(1), ROOMY);
    let reads = 0;
    let wake = (): void => undefined;
    const store = asFixture<ExecutionStreamRepository>({
      readAfter: (...args: Parameters<ExecutionStreamRepository["readAfter"]>) => {
        reads += 1;
        return streams.readAfter(...args);
      },
      watchTree: (_tree: unknown, onWake: () => void) => {
        wake = onWake;
        return Promise.resolve({ close: () => Promise.resolve() });
      },
    });
    const stop = new AbortController();
    const reading = drain(watch({ signal: stop.signal }, { streams: store }));
    await tick();
    expect(reads).toBe(1);

    wake();
    await tick();
    expect(reads).toBe(2);
    // the store tells again and again, and nothing moved: the poll is the pace now
    wake();
    wake();
    await tick();
    expect(reads).toBe(2);
    await clock.advance(WATCH_POLL);
    await tick();
    expect(reads).toBe(3);

    // a wake that follows a move is heard at once
    await streams.appendBatch(TREE, many(1), ROOMY);
    wake();
    await tick();
    expect(reads).toBe(4);
    wake();
    await tick();
    expect(reads).toBe(5);
    stop.abort();
    expect(await reading).toHaveLength(2);
  });

  it("an abort while it waits ends it at once, never on the poll; its sleep is let go either way", async () => {
    const { streams, clock, watch } = world();
    await streams.appendBatch(TREE, many(1), ROOMY);
    const stop = new AbortController();
    const reading = drain(watch({ signal: stop.signal }));
    await tick();

    stop.abort();
    const seen = await reading;

    expect(seen).toHaveLength(1);
    expect(clock.signals.length).toBeGreaterThan(0);
    expect(clock.signals.every((signal) => signal?.aborted === true)).toBe(true);
  });

  it("a wait that a wake-up ends lets its sleep go, and takes back the listener it put on the reader's signal", async () => {
    const { streams, clock, watch } = world();
    await streams.appendBatch(TREE, many(1), ROOMY);
    const added: string[] = [];
    const removed: string[] = [];
    const signal = asFixture<AbortSignal>({
      aborted: false,
      addEventListener: (name: string, _listener: unknown, options: unknown) =>
        added.push(`${name}:${JSON.stringify(options)}`),
      removeEventListener: (name: string) => removed.push(name),
    });
    const reading = drain(watch({ signal }));
    await tick();

    await streams.appendBatch(TREE, [], { ...ROOMY, isTerminal: true });
    await reading;

    expect(added).toContain('abort:{"once":true}');
    expect(removed).toContain("abort");
    expect(clock.signals.at(0)?.aborted).toBe(true);
    await clock.advance(ms(1));
  });
});

const view = (event: ExecutionTimelineEvent): SequencedExecutionEvent => ({
  ...delta(TREE, "x"),
  sequence: 1,
  event,
});
const STEP = { agent: "a", visit: 1, branch: "b", attempt: 1 };

describe("what each view shows (#1613)", () => {
  it("a client sees the chat-safe kinds as they are, and no other", () => {
    const shown: ExecutionTimelineEvent[] = [
      { kind: "cursor-expired", requestedAfterSequence: 1, firstAvailableSequence: 9 },
      { kind: "execution-started", start: "s", threadId: "t" },
      { kind: "text-delta", step: STEP, delta: "x" },
      { kind: "discarded", step: STEP, reason: StreamDiscardReason.Failed },
      { kind: "tool-call", step: STEP, tool: "t" },
      { kind: "execution-resumed", reason: ResumeReason.Answered },
      { kind: "execution-ended", status: "finished" },
    ];
    const hidden: ExecutionTimelineEvent[] = [
      { kind: "step-started", step: asFixture<StepRecord>({}) },
      { kind: "step-ended", step: asFixture<StepRecord>({}), costUsd: 0, durationMs: 1 },
      {
        kind: "tool-ended",
        step: asFixture<StepRecord>({}),
        status: ToolCallStatus.Succeeded,
        isResultTruncated: false,
      },
      {
        kind: "rag-retrieved",
        step: asFixture<StepRecord>({}),
        rag: "r",
        mode: "lexical",
        resultsCount: 1,
      },
      {
        kind: "lease-takeover",
        leaseExecutionId: "l",
        token: 1,
        holderInstanceId: "h",
        reason: LeaseTakeoverReason.Expired,
      },
      {
        kind: "step-handed-over",
        step: asFixture<StepRecord>({}),
        token: 1,
        holderInstanceId: "h",
        reason: HandOverReason.LeaseLost,
        site: HandOverSite.Step,
      },
      { kind: "execution-steered", steerId: "s", outcome: SteerOutcome.Recorded },
    ];

    for (const event of shown) expect(clientEventOf(view(event)), event.kind).toEqual(view(event));
    for (const event of hidden) expect(clientEventOf(view(event)), event.kind).toBeUndefined();
    for (const event of [...shown, ...hidden])
      expect(viewedEventOf(view(event), "operator")).toEqual(view(event));
  });

  it("a client sees that a pause waits and for how many, that the framework holds it when it does, and never why", () => {
    const held = view({
      kind: "execution-paused",
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
      pendingCount: 2,
    });
    const plain = view({ kind: "execution-paused", pendingCount: 1 });
    const unheld = view({ kind: "execution-paused", isHeld: false, pendingCount: 0 });

    expect(clientEventOf(held)?.event).toEqual({
      kind: "execution-paused",
      isHeld: true,
      pendingCount: 2,
    });
    expect(clientEventOf(plain)?.event).toStrictEqual({
      kind: "execution-paused",
      pendingCount: 1,
    });
    expect(clientEventOf(unheld)?.event).toEqual({
      kind: "execution-paused",
      isHeld: false,
      pendingCount: 0,
    });
    expect(clientEventOf(plain)).toEqual(plain);
  });

  it("wakes immediately on the first empty read when the store notifies a new event", async () => {
    const { streams, watch } = world({ ownerId: "u1" });
    const seen: SequencedExecutionEvent[] = [];
    const reading = (async () => {
      for await (const ev of watch()) seen.push(ev);
    })();
    await tick();
    // append before any poll tick fires: only the store's wake-up ends the first wait
    await streams.appendBatch(TREE, many(1), { ...ROOMY, isTerminal: true });
    await tick();
    await reading;
    expect(seen).toHaveLength(1);
  });

  it("a spurious wake-up before the stream exists (readAfter returns undefined) does not throw and waits for the poll", async () => {
    const { clock, watch } = world({ ownerId: "u1" });
    let reads = 0;
    let wake = (): void => undefined;
    let resolveRead: (() => void) | undefined;
    const waitForRead = (target: number): Promise<void> =>
      reads >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            resolveRead = () => {
              if (reads >= target) {
                resolveRead = undefined;
                resolve();
              }
            };
          });
    const store = asFixture<ExecutionStreamRepository>({
      readAfter: () => {
        reads += 1;
        resolveRead?.();
        return Promise.resolve(undefined);
      },
      watchTree: (_tree: unknown, onWake: () => void) => {
        wake = onWake;
        return Promise.resolve({ close: () => Promise.resolve() });
      },
    });
    const stop = new AbortController();
    const reading = drain(watch({ signal: stop.signal }, { streams: store }));
    await waitForRead(1);

    // first wake triggers a second read that still returns undefined (#isWoken is true, slice is undefined)
    wake();
    await waitForRead(2);
    expect(reads).toBe(2);

    // poll advances and reads again
    await clock.advance(WATCH_POLL);
    await waitForRead(3);
    expect(reads).toBe(3);

    stop.abort();
    expect(await reading).toEqual([]);
  });
});
