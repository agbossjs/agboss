/** #1878: the notes of the takes that read a tree: the chain of the tokens, and how far back each holder died while it read. */
import { describe, expect, it, vi } from "vitest";
import { treesReadBy, RecentIds } from "../../src/app/recent-ids.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import { HolderWord } from "../../src/app/holder-word.js";
import {
  assertRead,
  ClosedCheckpointSaver,
  keptUnread,
  unreadOf,
  withoutCheckpoint,
} from "../../src/app/unread-tree.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { forgottenTakeovers } from "../../src/app/takeover-streak.js";
import { lostText, READING } from "../../src/app/takeover-text.js";
import { GivenUpWhy } from "../../src/app/lease-abandon.js";
import { takeoverNotesIn } from "../../src/app/takeover-reading.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import {
  InMemoryExecutionTreeRepository,
  type ExecutionTreeValue,
} from "../../src/infrastructure/execution-tree.repository.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const ROOT = { tenantId: "acme", rootExecutionId: "root-1" };
const TAKE = { reason: LeaseTakeoverReason.Recovered };

/** The take of `token`, over the one of `previous`. */
const leaseOf = (token: number, previous?: number, executionId = "root-1"): ExecutionLease =>
  asFixture<ExecutionLease>({
    tenantId: "acme",
    rootExecutionId: executionId,
    token,
    takenOverFrom: previous === undefined ? undefined : { token: previous },
  });

function rigOf({
  max = 3,
  isOutage = () => false,
}: { readonly max?: number; readonly isOutage?: (own: readonly string[]) => boolean } = {}) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const { noteReading: note, keepGivenUp } = takeoverNotesIn(trees, {
    max,
    outages: { explains: isOutage },
  });
  if (note === undefined) throw new Error("a limit is set");
  return { trees, note, keepGivenUp };
}

describe("#1878: a take that reads its tree", () => {
  it("over a dead reader counts it, and as many before it as died the same way", async () => {
    const { note } = rigOf();

    expect((await note(leaseOf(2, 1), TAKE))?.streak).toBeUndefined();
    expect((await note(leaseOf(3, 2), TAKE))?.streak).toEqual({ counted: 2, spared: 0 });
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toEqual({ counted: 3, spared: 0 });
  });

  it("says when nobody is to read the tree any more: at the limit, or at the ceiling of the spared", async () => {
    const counted = rigOf({ max: 2 });
    expect((await counted.note(leaseOf(2, 1), TAKE))?.isAtLimit).toBe(false);
    expect((await counted.note(leaseOf(3, 2), TAKE))?.isAtLimit).toBe(true);

    const spared = rigOf({ max: 1, isOutage: () => true });
    const atLimit: unknown[] = [];
    for (let token = 2; token < 12; token += 1)
      atLimit.push((await spared.note(leaseOf(token, token - 1), TAKE))?.isAtLimit);
    expect(atLimit).toEqual([...Array.from({ length: 9 }, () => false), true]);
  });

  it("writes nothing for a lease its last holder gave back, and the chain ends there", async () => {
    const { note } = rigOf();
    await note(leaseOf(2, 1), TAKE);

    expect(await note(leaseOf(3), TAKE)).toBeUndefined();
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toBeUndefined();
  });

  it("over a holder that had read counts none: it died of the work", async () => {
    const { note, trees } = rigOf();
    await note(leaseOf(2, 1), TAKE);
    await (await note(leaseOf(3, 2), TAKE))?.read();

    expect(await trees.findByIdInTree(ROOT, "@agboss/takeover-read/root-1/3")).toBe(true);
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toBeUndefined();
  });

  it("counts anew after a lift", async () => {
    const { note, trees } = rigOf();
    await note(leaseOf(2, 1), TAKE);
    await note(leaseOf(3, 2), TAKE);
    await forgottenTakeovers(trees, ROOT, 1);

    expect((await note(leaseOf(4, 3), TAKE))?.streak).toBeUndefined();
    expect((await note(leaseOf(5, 4), TAKE))?.streak).toEqual({ counted: 2, spared: 0 });
  });

  it("spares a death an outage explains, and one whose holder wrote that it lives", async () => {
    let isDown = true;
    const { note, keepGivenUp } = rigOf({ isOutage: () => isDown });
    await note(leaseOf(2, 1), TAKE);
    isDown = false;
    await keepGivenUp({ tree: ROOT, executionId: "root-1", token: 2 }, GivenUpWhy.Unreached);

    expect((await note(leaseOf(3, 2), TAKE))?.streak).toEqual({ counted: 0, spared: 2 });
    expect((await note(leaseOf(4, 3), TAKE))?.streak).toEqual({ counted: 1, spared: 2 });
  });

  it("looks back no further than the ceiling", async () => {
    const { note } = rigOf({ max: 1 });
    for (let token = 2; token < 15; token += 1) await note(leaseOf(token, token - 1), TAKE);

    expect((await note(leaseOf(15, 14), TAKE))?.streak).toEqual({ counted: 10, spared: 0 });

    // mixed counted + spared stops at counted + spared === most (10), not counted - spared
    const mixed = rigOf({ max: 1 });
    for (let token = 1; token <= 12; token += 1) {
      await mixed.trees.saveIfAbsentInTree(
        ROOT,
        `@agboss/takeover-reading/root-1/${String(token)}`,
        {
          after: token - 1,
          lifts: 0,
          isSpared: token >= 8, // tokens 8..12 spared (5), tokens 3..7 counted (5)
        },
      );
    }
    expect((await mixed.note(leaseOf(13, 12), TAKE))?.streak).toEqual({ counted: 5, spared: 5 });
  });

  it("passes both rootExecutionId and executionId to outage checks", async () => {
    const seenOwn: (readonly string[])[] = [];
    const { note } = rigOf({
      isOutage: (own) => {
        seenOwn.push(own);
        return own.includes("root-1") && own.includes("child-1");
      },
    });
    const take = { ...TAKE, rootExecutionId: "root-1" };
    await note(leaseOf(2, 1, "child-1"), take);
    expect((await note(leaseOf(3, 2, "child-1"), take))?.streak).toEqual({ counted: 0, spared: 2 });
    expect(seenOwn).toEqual([
      ["root-1", "child-1"],
      ["root-1", "child-1"],
    ]);
  });

  it("a child has a chain of its own, in the keys of its root's tree", async () => {
    const { note, trees } = rigOf();
    const take = { ...TAKE, rootExecutionId: "root-1" };
    await note(leaseOf(2, 1), TAKE);
    await note(leaseOf(2, 1, "child-1"), take);

    expect((await note(leaseOf(3, 2, "child-1"), take))?.streak).toEqual({ counted: 2, spared: 0 });
    expect(await trees.findByIdInTree(ROOT, "@agboss/takeover-reading/child-1/3")).toEqual({
      after: 2,
      lifts: 0,
      isSpared: false,
    });
  });

  it.each<ExecutionTreeValue>([
    null,
    "text",
    { after: "2", lifts: 0 },
    { after: 2 },
    { after: 2, lifts: "0" },
  ])("a note nobody can read (%j) ends the chain", async (damaged) => {
    const { note, trees } = rigOf();
    await trees.saveIfAbsentInTree(ROOT, "@agboss/takeover-reading/root-1/2", damaged);

    expect((await note(leaseOf(3, 2), TAKE))?.streak).toBeUndefined();
  });

  it("without a limit there is no note to write", () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());

    expect(takeoverNotesIn(trees, undefined).noteReading).toBeUndefined();
  });
});

describe("#1878: the trees a process has read", () => {
  it("forgets the oldest first, and one seen again is the newest", () => {
    const ids = new RecentIds(2);
    for (const id of ["a", "b", "a", "c"]) ids.add(id);

    expect(["a", "b", "c"].map((id) => ids.has(id))).toEqual([true, false, true]);
  });

  it("are those of one application's instance", () => {
    const [one, other] = [asFixture<AppDeps>({}), asFixture<AppDeps>({})];
    treesReadBy(one).add("root-1");

    expect(treesReadBy(one).has("root-1")).toBe(true);
    expect(treesReadBy(other).has("root-1")).toBe(false);
  });
});

describe("#1878: unread trees (unread-tree.ts)", () => {
  it("keeps and reads back unread state under its lift-scoped key, defaulting unknown reasons to TakeoverLimit", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await keptUnread(trees, ROOT, {
      reason: HoldReason.TakeoverCeiling,
      streak: { counted: 2, spared: 1 },
    });

    expect(await trees.findByIdInTree(ROOT, "@agboss/takeover-unread/0")).toEqual({
      reason: HoldReason.TakeoverCeiling,
      counted: 2,
      spared: 1,
    });
    expect(await unreadOf(trees, ROOT)).toEqual({
      reason: HoldReason.TakeoverCeiling,
      streak: { counted: 2, spared: 1 },
    });

    await forgottenTakeovers(trees, ROOT, 1);
    expect(await unreadOf(trees, ROOT)).toBeUndefined();
    await trees.saveIfAbsentInTree(ROOT, "@agboss/takeover-unread/1", null);
    expect(await unreadOf(trees, ROOT)).toBeUndefined();

    await forgottenTakeovers(trees, ROOT, 2);
    await keptUnread(trees, ROOT, {
      reason: HoldReason.TakeoverLimit,
      streak: { counted: 3, spared: 0 },
    });
    expect(await unreadOf(trees, ROOT)).toEqual({
      reason: HoldReason.TakeoverLimit,
      streak: { counted: 3, spared: 0 },
    });
  });

  it("assertRead resolves when readable and throws HoldUndoBlocked naming the root when unread", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await expect(assertRead(trees, ROOT)).resolves.toBeUndefined();

    await keptUnread(trees, ROOT, {
      reason: HoldReason.TakeoverLimit,
      streak: { counted: 3, spared: 0 },
    });
    await expect(assertRead(trees, ROOT)).rejects.toMatchObject({
      name: ExecutionError.HoldUndoBlocked.name,
      message:
        "execution root-1 cannot be cancelled: reading its checkpoint took its processes down, so its undo cannot be read — repair that, lift the hold and cancel again, or stop it (app.stop)",
    });
  });

  it("ClosedCheckpointSaver blocks reads with Malformed CheckpointUnsealError and delegates writes/deletes", async () => {
    const put = vi.fn(() => Promise.resolve({ configurable: { thread_id: "t-1" } }));
    const putWrites = vi.fn(() => Promise.resolve());
    const deleteThread = vi.fn(() => Promise.resolve());
    const inner = { serde: {}, put, putWrites, deleteThread };
    const saver = new ClosedCheckpointSaver(inner as never);

    await expect(saver.getTuple()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof CheckpointUnsealError &&
        error.reason === UnsealReason.Malformed &&
        error.cause instanceof Error &&
        error.cause.message === "reading it took its processes down",
    );
    expect(() => saver.list()).toThrow(CheckpointUnsealError);
    await expect(saver.put({} as never, {} as never, {} as never, {})).resolves.toEqual({
      configurable: { thread_id: "t-1" },
    });
    await saver.putWrites({} as never, [], "task-1");
    await saver.deleteThread("t-1");
    expect(put).toHaveBeenCalledOnce();
    expect(putWrites).toHaveBeenCalledOnce();
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith("t-1");
  });

  it("withoutCheckpoint returns parts unchanged without pause and wraps only checkpointer when present", () => {
    const noPause = { deps: {} };
    expect(withoutCheckpoint(noPause as never)).toBe(noPause);

    const marker = { id: "pauses-marker" };
    const withPause = {
      deps: { pause: { checkpointer: { serde: {} }, pauses: marker } },
    };
    const closed = withoutCheckpoint(withPause as never) as {
      deps: { pause: { checkpointer: unknown; pauses: unknown } };
    };
    expect(closed.deps.pause.checkpointer).toBeInstanceOf(ClosedCheckpointSaver);
    expect(closed.deps.pause.pauses).toBe(marker);
  });
});

describe("#1878: HolderWord", () => {
  it("gives nothing when the lease token is already undefined", async () => {
    const keepGivenUp = vi.fn(() => Promise.resolve());
    const word = new HolderWord({
      taking: { clock: new VirtualClock(), keepGivenUp } as never,
      lost: new AbortController().signal,
      working: new AbortController().signal,
      tree: ROOT,
      take: undefined,
      token: () => undefined,
    });

    await word.forStopped();
    expect(keepGivenUp).not.toHaveBeenCalled();
  });

  it("uses the tree's rootExecutionId when take is undefined", async () => {
    const keepGivenUp = vi.fn(() => Promise.resolve());
    const word = new HolderWord({
      taking: { clock: new VirtualClock(), keepGivenUp } as never,
      lost: new AbortController().signal,
      working: new AbortController().signal,
      tree: ROOT,
      take: undefined,
      token: () => 5,
    });

    await word.forStopped();
    expect(keepGivenUp).toHaveBeenCalledExactlyOnceWith(
      { tree: ROOT, executionId: "root-1", token: 5 },
      GivenUpWhy.Stopped,
    );
  });
});

describe("#1878: lostText formatting (takeover-text.ts)", () => {
  it("formats step, undo, reading, overflow, spared, and slow takeover messages", () => {
    expect(lostText("exec-1", { counted: 2, spared: 0 }, { kind: "step", steps: [] })).toBe(
      "execution exec-1 lost its process 2 times before its first step, without finishing a step in between",
    );
    expect(
      lostText("exec-1", { counted: 3, spared: 0 }, { kind: "step", steps: ["a", "b", "c"] }),
    ).toBe(
      "execution exec-1 lost its process 3 times in a, b, c, without finishing a step in between",
    );
    expect(
      lostText(
        "exec-1",
        { counted: 3, spared: 0 },
        { kind: "step", steps: ["a", "b", "c", "d", "e", "a"] },
      ),
    ).toBe(
      "execution exec-1 lost its process 3 times in a, b, c and 2 more, without finishing a step in between",
    );
    expect(
      lostText("exec-1", { counted: 2, spared: 1 }, { kind: "undo", steps: ["u1", "u2"] }),
    ).toBe(
      "execution exec-1 lost its process 3 times in the undo u1, u2, without finishing an undo in between, 1 of them while a store could not be reached",
    );
    const slow = lostText(
      "exec-1",
      { counted: 2, spared: 0, slow: 2 },
      { kind: "step", steps: ["s"] },
    );
    expect(slow).toContain("2 of them because the work inside a fenced effect");
    expect(slow).toContain("of its store call");
    expect(
      lostText("exec-1", { counted: 2, spared: 0 }, { kind: "step", steps: ["s"] }),
    ).not.toContain("fenced effect");
    expect(lostText("exec-1", { counted: 2, spared: 0 }, READING)).toBe(
      "execution exec-1 lost its process 2 times, the last while its checkpoint or its payload was read",
    );
    expect(lostText("exec-1", { counted: 1, spared: 2 }, READING)).toBe(
      "execution exec-1 lost its process 3 times, the last 2 while its checkpoint or its payload was read, 2 of them while a store could not be reached",
    );
  });
});
