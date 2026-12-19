import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import type { SequencedExecutionEvent } from "../../src/infrastructure/execution-stream.repository.js";
import { capped, delta, TREE } from "../../src/testing/contracts/execution-stream-data.js";
import {
  watchedExecution,
  WATCH_POLL,
  type WatchedIdentity,
  type WatchRequest,
} from "../../src/app/watch-execution.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { SteerOutcome } from "../../src/core/observability.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import type { StreamStep } from "../../src/run/types.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE_ID = { tenantId: TREE.tenantId, rootExecutionId: TREE.rootExecutionId };
const ROOMY = capped(1000);
const AT = new Date(Date.UTC(2026, 11, 1, 9)).toISOString();

const operatorEvent = (
  event: SequencedExecutionEvent["event"],
): Omit<SequencedExecutionEvent, "sequence"> => ({ ...delta(TREE, "x"), at: AT, event });

/** A watch of the tree: its store, its clock, and who the records say it belongs to. */
function world(identity: WatchedIdentity | "unknown" = { ownerId: "owner-1" }) {
  const database = new InMemoryDatabase();
  const streams = new InMemoryExecutionStreamRepository(database);
  const clock = new VirtualClock();
  const state: { identity: WatchedIdentity | undefined } = {
    identity: identity === "unknown" ? undefined : identity,
  };
  const watch = (request: Partial<WatchRequest> = {}) =>
    watchedExecution(
      { streams, clock, identityOf: () => Promise.resolve(state.identity) },
      {
        tree: TREE_ID,
        afterSequence: 0,
        view: "operator",
        isFollowing: true,
        ...request,
      },
    );
  return { database, streams, clock, state, watch };
}

/** Lets the work already started run to where it waits (a few turns of the real event loop). */
const tick = async (): Promise<void> => {
  for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

const drained = async (events: AsyncIterable<SequencedExecutionEvent>) => {
  const seen: SequencedExecutionEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
};

const writes = (count: number, from = 1) =>
  Array.from({ length: count }, (_, at) => delta(TREE, `t${String(from + at)}`, at));

describe("watchExecution (#1613)", () => {
  it("AC1: a watch from 0 gets every event, gapless, and ends with the tree's end", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(3), ROOMY);
    await streams.appendBatch(TREE, [], { ...ROOMY, isTerminal: true });

    const seen = await drained(watch());

    expect(seen.map((event) => event.sequence)).toEqual([1, 2, 3]);
  });

  it("AC1: a reconnect from a cursor gets exactly the events after it, on another instance's reader", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(6), { ...ROOMY, isTerminal: true });

    const seen = await drained(watch({ afterSequence: 4 }));

    expect(seen.map((event) => event.sequence)).toEqual([5, 6]);
  });

  it("AC1: a followed watch waits for the events a writer appends later, and ends at the end", async () => {
    const { streams, watch, clock } = world();
    await streams.appendBatch(TREE, writes(1), ROOMY);
    const reading = drained(watch());
    await tick();
    await clock.advance(WATCH_POLL);

    await streams.appendBatch(TREE, writes(2, 2), { ...ROOMY, isTerminal: true });
    await tick();
    await clock.advance(WATCH_POLL);

    expect((await reading).map((event) => event.sequence)).toEqual([1, 2, 3]);
  });

  it("AC1: a watch wakes at once when the store tells the tree moved, with no poll elapsed", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(1), ROOMY);
    const reading = drained(watch());
    await tick();

    await streams.appendBatch(TREE, writes(1, 2), { ...ROOMY, isTerminal: true });

    expect((await reading).map((event) => event.sequence)).toEqual([1, 2]);
  });

  it("AC1: with follow off, a watch drains what is there and returns, whether the tree ended or not", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(2), ROOMY);

    const seen = await drained(watch({ isFollowing: false }));

    expect(seen.map((event) => event.sequence)).toEqual([1, 2]);
  });

  it("AC1: a root with no stream yet that the records know (an enqueued one) is waited for, then read", async () => {
    const { streams, watch, clock } = world({ ownerId: "owner-1" });
    const reading = drained(watch());
    await tick();
    await clock.advance(WATCH_POLL);

    await streams.appendBatch(TREE, writes(1), { ...ROOMY, isTerminal: true });
    await tick();
    await clock.advance(WATCH_POLL);

    expect((await reading).map((event) => event.sequence)).toEqual([1]);
  });

  it("AC1: with follow off, a known root with no stream yet gives nothing and returns", async () => {
    const { watch } = world({ ownerId: "owner-1" });

    expect(await drained(watch({ isFollowing: false }))).toEqual([]);
  });

  it("AC1: a root neither the stream nor the records know is ExecutionError.UnknownExecution", async () => {
    const { watch } = world("unknown");

    await expect(drained(watch())).rejects.toBeInstanceOf(ExecutionError.UnknownExecution);
    await expect(drained(watch())).rejects.toMatchObject({ code: "execution.unknown-execution" });
  });

  it("AC1: another tenant's root is unknown: its stream is not read", async () => {
    const { streams, watch } = world("unknown");
    await streams.appendBatch(TREE, writes(1), ROOMY);

    await expect(
      drained(watch({ tree: { tenantId: "acme", rootExecutionId: TREE.rootExecutionId } })),
    ).rejects.toBeInstanceOf(ExecutionError.UnknownExecution);
  });

  it("AC1: the client view shows the chat-safe events only, and no instance id, hash or hold reason", async () => {
    const { streams, watch } = world();
    const step = asFixture<
      Extract<SequencedExecutionEvent["event"], { kind: "step-started" }>["step"]
    >({ id: "s" });
    await streams.appendBatch(
      TREE,
      [
        operatorEvent({ kind: "execution-started", start: "Start", threadId: "thread-1" }),
        operatorEvent({ kind: "step-started", step }),
        operatorEvent({
          kind: "lease-takeover",
          leaseExecutionId: "root-1",
          token: 2,
          holderInstanceId: "pod-b",
          reason: LeaseTakeoverReason.Expired,
        }),
        operatorEvent({ kind: "text-delta", step: asFixture<StreamStep>({}), delta: "hi" }),
        operatorEvent({
          kind: "execution-paused",
          isHeld: true,
          holdReason: HoldReason.CheckpointUnreadable,
          pendingCount: 2,
        }),
        operatorEvent({ kind: "execution-steered", steerId: "s1", outcome: SteerOutcome.Consumed }),
        operatorEvent({ kind: "execution-ended", status: "finished" }),
      ],
      { ...ROOMY, isTerminal: true },
    );

    const client = await drained(watch({ view: "client", ownerId: "owner-1" }));
    const operator = await drained(watch());

    expect(client.map((event) => event.sequence)).toEqual([1, 4, 5, 7]);
    expect(client.map((event) => event.event.kind)).toEqual([
      "execution-started",
      "text-delta",
      "execution-paused",
      "execution-ended",
    ]);
    expect(client[2]?.event).toEqual({ kind: "execution-paused", isHeld: true, pendingCount: 2 });
    expect(operator.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(JSON.stringify(client)).not.toContain("pod-b");
  });

  it("AC1: the client view of another owner's thread is ExecutionError.ThreadOwnerMismatch, and a missing owner too", async () => {
    const { streams, watch } = world({ ownerId: "owner-1" });
    await streams.appendBatch(TREE, writes(1), ROOMY);

    await expect(drained(watch({ view: "client", ownerId: "owner-2" }))).rejects.toBeInstanceOf(
      ExecutionError.ThreadOwnerMismatch,
    );
    await expect(drained(watch({ view: "client" }))).rejects.toBeInstanceOf(
      ExecutionError.ThreadOwnerMismatch,
    );
  });

  it("AC1: the client view of a thread with no owner needs none, and of an unknown root is UnknownExecution", async () => {
    const owned = world({});
    await owned.streams.appendBatch(TREE, writes(1), { ...ROOMY, isTerminal: true });
    const unknown = world("unknown");
    await unknown.streams.appendBatch(TREE, writes(1), { ...ROOMY, isTerminal: true });

    expect(await drained(owned.watch({ view: "client" }))).toHaveLength(1);
    await expect(drained(unknown.watch({ view: "client" }))).rejects.toBeInstanceOf(
      ExecutionError.UnknownExecution,
    );
  });

  it("AC3: a cursor the ring buffer passed gets a cursor-expired event first, naming where the buffer begins", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(100), capped(50, { isTerminal: true }));

    const seen = await drained(watch({ afterSequence: 30 }));

    expect(seen[0]).toMatchObject({
      sequence: 50,
      event: { kind: "cursor-expired", requestedAfterSequence: 30, firstAvailableSequence: 51 },
    });
    expect(seen.slice(1).map((event) => event.sequence)).toEqual(
      Array.from({ length: 50 }, (_, at) => at + 51),
    );
  });

  it("AC3: a reader that falls behind the buffer while it follows is told too, not left with a silent gap", async () => {
    const { streams, watch, clock } = world();
    await streams.appendBatch(TREE, writes(3), capped(50));
    const reading = drained(watch({ afterSequence: 1 }));
    await tick();
    await clock.advance(WATCH_POLL);

    await streams.appendBatch(TREE, writes(100, 4), capped(50, { isTerminal: true }));
    await tick();
    await clock.advance(WATCH_POLL);

    const kinds = (await reading).map((event) => event.event.kind);
    expect(kinds.filter((kind) => kind === "cursor-expired")).toHaveLength(1);
  });

  it("AC3: a cursor right before the buffer, or at 0, is no expiry: nothing was missed that the cursor held", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(100), capped(50, { isTerminal: true }));

    const edge = await drained(watch({ afterSequence: 50 }));
    const fresh = await drained(watch({ afterSequence: 0 }));

    expect(edge.map((event) => event.event.kind)).not.toContain("cursor-expired");
    expect(fresh.map((event) => event.event.kind)).not.toContain("cursor-expired");
    expect(edge).toHaveLength(50);
  });

  it("AC3: the client view keeps a cursor-expired event", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(100), capped(50, { isTerminal: true }));

    const seen = await drained(watch({ afterSequence: 10, view: "client", ownerId: "owner-1" }));

    expect(seen[0]?.event.kind).toBe("cursor-expired");
  });

  it("AC2: a tree erased before the watch is ExecutionError.Erased, and nothing of it is yielded", async () => {
    const { streams, database, watch } = world();
    await streams.appendBatch(TREE, writes(2), ROOMY);
    database.treeFences.set(
      treeKeyOf(TREE.tenantId, TREE.rootExecutionId),
      asFixture({ erasedAt: 1 }),
    );

    await expect(drained(watch())).rejects.toBeInstanceOf(ExecutionError.Erased);
  });

  it("AC2: a tree erased while a watch waits ends the watch with ExecutionError.Erased at once", async () => {
    const { streams, database, watch } = world();
    await streams.appendBatch(TREE, writes(1), ROOMY);
    const seen: SequencedExecutionEvent[] = [];
    // the outcome is taken at once: the erasure rejects it before the test awaits it
    const reading = (async () => {
      for await (const event of watch()) seen.push(event);
    })().then(
      () => undefined,
      (error: unknown) => error,
    );
    await tick();

    database.treeFences.set(
      treeKeyOf(TREE.tenantId, TREE.rootExecutionId),
      asFixture({ erasedAt: 1 }),
    );
    await streams.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: TREE.tenantId },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(await reading).toBeInstanceOf(ExecutionError.Erased);
  });

  it("an aborted watch ends without an error, and closes its wake-up", async () => {
    const { streams, database, watch } = world();
    await streams.appendBatch(TREE, writes(1), ROOMY);
    const stop = new AbortController();
    const seen: number[] = [];

    for await (const event of watch({ signal: stop.signal })) {
      seen.push(event.sequence);
      stop.abort();
    }

    expect(seen).toEqual([1]);
    expect(database.executionStreamWatchers.size).toBe(0);
  });

  it("an event is a copy: a reader that changes it changes nothing in the store", async () => {
    const { streams, watch } = world();
    await streams.appendBatch(TREE, writes(1), { ...ROOMY, isTerminal: true });

    const [first] = await drained(watch());
    (first as { at: string }).at = "changed";

    expect((await drained(watch()))[0]?.at).not.toBe("changed");
  });
});
