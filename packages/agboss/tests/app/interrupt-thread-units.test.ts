/**
 * #1356 (cancel shard) — the commands of an operator on a thread, on their own (#1341b, #1341c): `app.pause`, `app.stop` and
 * `app.unpause` — what each admits, checks and refuses first, which trees it marks and with what, and what a
 * thread that rests, runs elsewhere or ended answers.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { KeyTextRule } from "../../src/core/errors.js";
import { leftByChange } from "../../src/core/made-change.js";
import { ExecutionOperation } from "../../src/core/observability.js";
import { CancelBound } from "../../src/app/cancel-bound.js";
import { InterruptSettlement } from "../../src/app/cancel-remote.js";
import {
  InterruptMode,
  PauseRequestState,
  StopRequestState,
} from "../../src/app/interrupt-types.js";
import { pauseThread } from "../../src/app/pause-thread.js";
import { requestChecksOf } from "../../src/app/request-checks.js";
import { cancelThread } from "../../src/app/cancel-thread.js";
import { stopThread } from "../../src/app/stop-thread.js";
import { unpauseThread } from "../../src/app/unpause-thread.js";
import { openAmong } from "./support/open-roots.js";

const stopped = vi.hoisted(() => ({ paused: vi.fn(), remote: vi.fn(), cancel: vi.fn() }));
vi.mock("../../src/app/cancel-paused.js", () => ({
  cancelledPaused: (...args: unknown[]) => stopped.paused(...args) as unknown,
}));
vi.mock("../../src/app/cancel-remote.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/cancel-remote.js")>()),
  remoteInterrupt: (...args: unknown[]) => stopped.remote(...args) as unknown,
  remoteCancel: (...args: unknown[]) => stopped.cancel(...args) as unknown,
}));

beforeEach(() => {
  stopped.paused.mockReset();
  stopped.remote.mockReset();
  stopped.cancel.mockReset();
  stopped.cancel.mockResolvedValue(false);
  stopped.paused.mockResolvedValue(false);
  stopped.remote.mockResolvedValue(InterruptSettlement.None);
});

const TREE = { tenantId: "acme", rootExecutionId: "run-1" };

interface Options {
  readonly trees?: readonly { tenantId: string; rootExecutionId: string }[];
  readonly records?: readonly unknown[];
  readonly marked?: { isCancelRequested: boolean; stop?: unknown };
  readonly pauses?: readonly { status: string }[];
  readonly pii?: boolean;
  readonly pauseMark?: unknown;
  readonly running?: boolean;
  /** What the record store answers of the thread's owner (`undefined`: no such thread). */
  readonly threadOwner?: { readonly owner: string | undefined };
}

/** What the commands read of their workflow's app. */
function partsOf(options: Options = {}) {
  const requests: unknown[] = [];
  const leases = {
    requestPause: vi.fn(() => Promise.resolve()),
    requestCancel: vi.fn(() => Promise.resolve(true)),
    requestStop: vi.fn(() => Promise.resolve(true)),
    markedOf: vi.fn(() => Promise.resolve(options.marked ?? { isCancelRequested: false })),
    pauseOf: vi.fn(() => Promise.resolve({ pause: options.pauseMark })),
  };
  const trees = { saveIfAbsentInTree: vi.fn(() => Promise.resolve(true)) };
  const turns = {
    lastTurns: vi.fn((_tenant: string, _thread: string, limit: number) =>
      Promise.resolve((options.records ?? []).slice(-limit)),
    ),
    findOpenRootsByThread: vi.fn(() => Promise.resolve(openAmong(options.records ?? []))),
    threadOwner: vi.fn(() => Promise.resolve(options.threadOwner)),
  };
  const live = {
    treesOf: vi.fn(() => options.trees ?? []),
    abort: vi.fn(() => options.running ?? false),
  };
  const known = vi.fn(() => Promise.resolve());
  // the durable root queue (#1614) holds nothing here: no root waits to be withdrawn
  const rootQueue = {
    findOpenByThread: vi.fn(() => Promise.resolve([])),
    findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
  };
  const paused = { drop: vi.fn(() => Promise.resolve()) };
  const mask = vi.fn((text: unknown) => Promise.resolve(`<${String(text)}>`));
  const deps = {
    turns,
    config: { name: "bundle-a", version: "7" },
    pause: {
      pauses: {
        findAllByTenantIdAndRootExecutionId: vi.fn(() => Promise.resolve(options.pauses ?? [])),
      },
    },
    ...(options.pii === true ? { pii: { observability: { value: mask } } } : {}),
  };
  const moves = {
    unpaused: vi.fn((_state: unknown, _call: unknown, _command: unknown) =>
      Promise.resolve({ marker: "output" }),
    ),
  };
  const parts = {
    deps,
    leases,
    trees,
    live,
    moves,
    paused,
    clock: { now: () => new Date("2026-11-20T10:00:00.000Z") },
    admit: vi.fn(async (request: unknown, checks: () => Promise<unknown>) => {
      requests.push(request);
      return checks();
    }),
    known,
    rootQueue,
  } as never;
  return { parts, requests, leases, trees, turns, live, known, deps, moves, mask, paused };
}

const record = (over: Record<string, unknown>) => ({
  workflow: "bundle-a",
  runId: "run-1",
  status: "running",
  ...over,
});

/** Each command refuses what is no key's text before it asks anything. */
const refusals = (
  run: (parts: never, threadId: string, options: Record<string, unknown>) => Promise<unknown>,
  optionsName: string,
) => {
  it("is admitted as the operation of the thread, its tenant defaulted, after the thread is checked as the caller's", async () => {
    const { parts, requests, known } = partsOf();
    await run(parts, "thread-1", { ownerId: "owner-1" }).catch(() => undefined);
    expect(requests).toEqual([
      expect.objectContaining({ tenantId: "default", threadId: "thread-1" }),
    ]);
    expect(known).toHaveBeenCalledWith({
      tenantId: "default",
      threadId: "thread-1",
      ownerId: "owner-1",
    });
    const second = partsOf();
    await run(second.parts, "thread-1", { tenantId: "acme" }).catch(() => undefined);
    expect(second.known).toHaveBeenCalledWith({
      tenantId: "acme",
      threadId: "thread-1",
      ownerId: undefined,
    });
  });

  it("refuses a tenant id, a thread id and an owner id that are no key's text, asking nothing", async () => {
    const bad = (threadId: string, options: Record<string, unknown>) => {
      const made = partsOf();
      return { made, promise: run(made.parts, threadId, options) };
    };
    await expect(bad("thread-1", { tenantId: "" }).promise).rejects.toThrow(/tenantId/);
    const thread = bad("", {});
    await expect(thread.promise).rejects.toBeInstanceOf(ExecutionError.InvalidThreadId);
    await expect(bad("", {}).promise).rejects.toMatchObject({
      rule: KeyTextRule.Length,
      message: expect.stringContaining("Not a thread id (length)") as unknown,
    });
    const owner = bad("thread-1", { ownerId: "" });
    await expect(owner.promise).rejects.toThrow(new RegExp(`${optionsName}[\\s\\S]*ownerId`));
    expect(owner.made.known).not.toHaveBeenCalled();
    expect(owner.made.turns.findOpenRootsByThread).not.toHaveBeenCalled();
  });
};

describe("#1356: `app.pause` of a thread", () => {
  refusals(
    (parts, threadId, options) => pauseThread(parts, threadId, options),
    "PauseExecutionOptions",
  );

  it("admits it as a Pause", async () => {
    const { parts, requests } = partsOf();
    await pauseThread(parts, "thread-1", {});
    expect(requests).toEqual([
      { operation: ExecutionOperation.Pause, tenantId: "default", threadId: "thread-1" },
    ]);
  });

  it("marks every tree moved here, AfterStep by default, then runs the thread's checks: Pausing", async () => {
    const trees = [TREE, { tenantId: "acme", rootExecutionId: "run-2" }];
    const made = partsOf({ trees });
    const check = vi.fn(() => Promise.resolve());
    requestChecksOf(made.live).watching({ tenantId: "acme", threadId: "thread-1" }, check);

    const output = await pauseThread(made.parts, "thread-1", { tenantId: "acme" });

    expect(output).toStrictEqual({ state: PauseRequestState.Pausing });
    expect(made.leases.requestPause.mock.calls).toStrictEqual([
      [
        trees[0],
        { mode: "after-step" },
        { tenantId: "acme", threadId: "thread-1", toStatus: "pausing", trigger: "pause" },
      ],
      [
        trees[1],
        { mode: "after-step" },
        { tenantId: "acme", threadId: "thread-1", toStatus: "pausing", trigger: "pause" },
      ],
    ]);
    expect(check).toHaveBeenCalledTimes(1);
    // a tree moved here: the stored roots are not read
    expect(made.turns.findOpenRootsByThread).not.toHaveBeenCalled();
  });

  it("keeps its mode, owner and the reason masked by the workflow's PII policy in the request and the row", async () => {
    const made = partsOf({ trees: [TREE], pii: true });
    await pauseThread(made.parts, "thread-1", {
      tenantId: "acme",
      ownerId: "op",
      reason: "why",
      mode: InterruptMode.Immediate,
    });
    expect(made.mask).toHaveBeenCalledWith("why");
    expect(made.leases.requestPause).toHaveBeenCalledWith(
      TREE,
      { mode: "immediate", reason: "<why>" },
      {
        tenantId: "acme",
        threadId: "thread-1",
        toStatus: "pausing",
        trigger: "pause",
        actor: "op",
        reason: "<why>",
      },
    );
  });

  it("refuses a tree with a cancel or stop request: AlreadyTerminal, nothing marked", async () => {
    const cancelling = partsOf({ trees: [TREE], marked: { isCancelRequested: true } });
    const error = await pauseThread(cancelling.parts, "thread-1", {}).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect((error as Error).message).toBe(
      'thread "thread-1" is being cancelled: it cannot be paused',
    );
    expect(cancelling.leases.requestPause).not.toHaveBeenCalled();
    expect(cancelling.leases.markedOf).toHaveBeenCalledWith(TREE);

    const stopping = partsOf({
      trees: [TREE],
      marked: { isCancelRequested: false, stop: { mode: InterruptMode.AfterStep } },
    });
    await expect(pauseThread(stopping.parts, "thread-1", {})).rejects.toThrow(
      'thread "thread-1" is being stopped: it cannot be paused',
    );
    expect(stopping.leases.requestPause).not.toHaveBeenCalled();
    // a stop beside a cancel is a cancel
    const both = partsOf({
      trees: [TREE],
      marked: { isCancelRequested: true, stop: { mode: InterruptMode.AfterStep } },
    });
    await expect(pauseThread(both.parts, "thread-1", {})).rejects.toThrow(/is being cancelled/);
  });

  describe("a thread with no tree moved here", () => {
    const rest = async (
      records: readonly unknown[],
      pauses: readonly { status: string }[] = [],
    ) => {
      const made = partsOf({ records, pauses });
      const output = await pauseThread(made.parts, "thread-1", {
        tenantId: "acme",
        ownerId: "op",
        reason: "r",
      });
      return { made, output };
    };

    it("is NotRunning when none of its roots runs or rests", async () => {
      const { made, output } = await rest([
        record({ status: "answered" }),
        record({ workflow: "other", status: "running" }),
        record({ runId: null, status: "running" }),
      ]);
      expect(output).toStrictEqual({ state: PauseRequestState.NotRunning });
      expect(made.leases.requestPause).not.toHaveBeenCalled();
      expect(made.turns.findOpenRootsByThread).toHaveBeenCalledWith("acme", "thread-1");
    });

    it("marks a running root of this workflow (held elsewhere): Pausing", async () => {
      const { made, output } = await rest([record({ status: "running" })]);
      expect(output).toStrictEqual({ state: PauseRequestState.Pausing });
      expect(made.leases.requestPause).toHaveBeenCalledWith(
        TREE,
        { mode: "after-step", reason: "r" },
        {
          tenantId: "acme",
          threadId: "thread-1",
          toStatus: "pausing",
          trigger: "pause",
          actor: "op",
          reason: "r",
        },
      );
    });

    it("freezes a root that rests: DualPaused at a business pause, ExternallyPaused otherwise: Paused", async () => {
      const dual = await rest([record({ status: "paused" })], [{ status: "pending" }]);
      expect(dual.output).toStrictEqual({ state: PauseRequestState.Paused });
      expect(dual.made.leases.requestPause).toHaveBeenCalledWith(
        TREE,
        expect.anything(),
        expect.objectContaining({ toStatus: "dual-paused" }),
      );
      const answered = await rest([record({ status: "paused" })], [{ status: "resolved" }]);
      expect(answered.made.leases.requestPause).toHaveBeenCalledWith(
        TREE,
        expect.anything(),
        expect.objectContaining({ toStatus: "dual-paused" }),
      );
      const parked = await rest([record({ status: "paused" })], [{ status: "expired" }]);
      expect(parked.output).toStrictEqual({ state: PauseRequestState.Paused });
      expect(parked.made.leases.requestPause).toHaveBeenCalledWith(
        TREE,
        expect.anything(),
        expect.objectContaining({ toStatus: "externally-paused" }),
      );
    });

    it("answers Pausing whenever one root is running, in either order, and skips a root with no run id", async () => {
      const first = await rest([
        record({ status: "running" }),
        record({ runId: "run-2", status: "paused" }),
      ]);
      expect(first.output).toStrictEqual({ state: PauseRequestState.Pausing });
      const second = await rest([
        record({ runId: "run-2", status: "paused" }),
        record({ status: "running" }),
      ]);
      expect(second.output).toStrictEqual({ state: PauseRequestState.Pausing });
      expect(second.made.leases.requestPause).toHaveBeenCalledTimes(2);
      const none = await rest([record({ runId: null, status: "paused" })]);
      expect(none.made.leases.requestPause).not.toHaveBeenCalled();
    });

    it("refuses a root with a cancel or stop mark", async () => {
      const made = partsOf({
        records: [record({ status: "running" })],
        marked: { isCancelRequested: false, stop: { mode: InterruptMode.Immediate } },
      });
      await expect(pauseThread(made.parts, "thread-1", {})).rejects.toThrow(/is being stopped/);
    });
  });
});

describe("#1356: `app.stop` of a thread", () => {
  refusals((parts, threadId, options) => stopThread(parts, threadId, options), "StopOptions");

  it("admits it as a Stop", async () => {
    const { parts, requests } = partsOf();
    await stopThread(parts, "thread-1", {});
    expect(requests).toEqual([
      { operation: ExecutionOperation.Stop, tenantId: "default", threadId: "thread-1" },
    ]);
  });

  it("marks every tree moved here with the stop's request, then runs the thread's checks: Stopping", async () => {
    const trees = [TREE, { tenantId: "acme", rootExecutionId: "run-2" }];
    const made = partsOf({ trees, pii: true });
    const check = vi.fn(() => Promise.resolve());
    requestChecksOf(made.live).watching({ tenantId: "acme", threadId: "thread-1" }, check);

    const output = await stopThread(made.parts, "thread-1", {
      tenantId: "acme",
      ownerId: "op",
      reason: "why",
    });

    expect(output).toStrictEqual({ state: StopRequestState.Stopping });
    const row = {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "stopping",
      trigger: "stop",
      actor: "op",
      reason: "<why>",
    };
    expect(made.leases.requestStop.mock.calls).toStrictEqual([
      [trees[0], "after-step", row],
      [trees[1], "after-step", row],
    ]);
    expect(made.trees.saveIfAbsentInTree).toHaveBeenCalledWith(trees[0], "@agboss/cancel-request", {
      kind: "stop",
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: "op",
      mode: "after-step",
      reason: "<why>",
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(stopped.paused).not.toHaveBeenCalled();
    expect(stopped.remote).not.toHaveBeenCalled();
  });

  it("writes an owner that is none as null, and an Immediate mode as it is", async () => {
    const made = partsOf({ trees: [TREE] });
    await stopThread(made.parts, "thread-1", { mode: InterruptMode.Immediate });
    expect(made.trees.saveIfAbsentInTree).toHaveBeenCalledWith(TREE, "@agboss/cancel-request", {
      kind: "stop",
      requestedAt: "2026-11-20T10:00:00.000Z",
      ownerId: null,
      mode: "immediate",
    });
    expect(made.leases.requestStop).toHaveBeenCalledWith(TREE, "immediate", {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "stopping",
      trigger: "stop",
    });
  });

  it("ends a thread that rests paused here: Stopped, asking nothing of another instance", async () => {
    stopped.paused.mockResolvedValue(true);
    const made = partsOf({ pii: true });
    const output = await stopThread(made.parts, "thread-1", {
      tenantId: "acme",
      ownerId: "op",
      reason: "why",
      mode: InterruptMode.Immediate,
    });
    expect(output).toStrictEqual({ state: StopRequestState.Stopped });
    const command = { ownerId: "op", reason: "<why>", kind: "stop", mode: "immediate" };
    expect(stopped.paused).toHaveBeenCalledWith(
      made.parts,
      { tenantId: "acme", threadId: "thread-1" },
      undefined,
      command,
    );
    expect(stopped.remote).not.toHaveBeenCalled();
  });

  it("asks another instance otherwise: what it settled is the state", async () => {
    const answers: [InterruptSettlement, StopRequestState][] = [
      [InterruptSettlement.Ended, StopRequestState.Stopped],
      [InterruptSettlement.Requested, StopRequestState.Stopping],
      [InterruptSettlement.None, StopRequestState.NotRunning],
    ];
    for (const [settled, state] of answers) {
      stopped.remote.mockResolvedValue(settled);
      const made = partsOf();
      expect(await stopThread(made.parts, "thread-1", { tenantId: "acme" })).toStrictEqual({
        state,
      });
      expect(stopped.remote).toHaveBeenLastCalledWith(
        made.parts,
        { tenantId: "acme", threadId: "thread-1" },
        { ownerId: undefined, reason: undefined, kind: "stop", mode: "after-step" },
      );
    }
  });
});

describe("#1356: `app.unpause` of a thread", () => {
  refusals(
    (parts, threadId, options) => unpauseThread(parts, threadId, options),
    "UnpauseExecutionOptions",
  );

  const unpause = (made: ReturnType<typeof partsOf>, options: Record<string, unknown> = {}) =>
    unpauseThread(made.parts, "thread-1", { tenantId: "acme", ...options });

  it("admits it as an Unpause", async () => {
    const made = partsOf({ records: [record({})], pauseMark: { mode: "after-step" } });
    await unpause(made);
    expect(made.requests).toEqual([
      { operation: ExecutionOperation.Unpause, tenantId: "acme", threadId: "thread-1" },
    ]);
  });

  it("is refused as ended for a thread whose roots all ended, NotPaused for one with none of this workflow", async () => {
    const ended = partsOf({ records: [record({ status: "answered" })] });
    const error = await unpause(ended).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect((error as Error).message).toBe('thread "thread-1" has ended: it cannot be unpaused');
    expect(ended.turns.lastTurns).toHaveBeenCalledWith("acme", "thread-1", 1);
    expect(ended.leases.pauseOf).not.toHaveBeenCalled();

    const nullRun = partsOf({ records: [record({ runId: null, status: "paused" })] });
    await expect(unpause(nullRun)).rejects.toBeInstanceOf(ExecutionError.AlreadyTerminal);

    for (const records of [
      [],
      [record({ workflow: "other", status: "paused" })],
      [record({ workflow: "other", status: "answered" })],
    ]) {
      const none = partsOf({ records, pauseMark: { mode: "after-step" } });
      const caught = await unpause(none).catch((error_: unknown) => error_);
      expect(caught).toBeInstanceOf(PauseError.NotPaused);
      expect((caught as Error).message).toBe('thread "thread-1" is not paused from outside');
      expect(none.moves.unpaused).not.toHaveBeenCalled();
    }
  });

  it("takes the last root that is alive and has a run, never the first, nor one with no run id", async () => {
    const made = partsOf({
      records: [
        record({ runId: "run-1", status: "paused" }),
        record({ runId: "run-2", status: "answered" }),
        record({ runId: null, status: "running" }),
      ],
      pauseMark: { mode: "after-step" },
    });
    await unpause(made);
    expect(made.leases.pauseOf).toHaveBeenCalledWith(TREE);
  });

  it("is NotPaused for a root whose lease row carries no pause, without waiting for a lease", async () => {
    const made = partsOf({ records: [record({ status: "running" })] });
    const error = await unpause(made).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PauseError.NotPaused);
    expect((error as Error).message).toBe('thread "thread-1" is not paused from outside');
    expect(made.moves.unpaused).not.toHaveBeenCalled();
  });

  it("moves the frozen tree with its state, the call and the operator's masked reason", async () => {
    const made = partsOf({
      records: [record({ status: "paused", configVersion: "3" })],
      pauseMark: { mode: "after-step" },
      pii: true,
    });
    const result = await unpause(made, { ownerId: "op", reason: "back", onStream: "x" });
    expect(result).toStrictEqual({ marker: "output" });
    expect(made.moves.unpaused).toHaveBeenCalledWith(
      { runId: "run-1", threadId: "thread-1", tenantId: "acme", startedVersion: "3" },
      { tenantId: "acme", ownerId: "op", reason: "back", onStream: "x" },
      { ownerId: "op", reason: "<back>" },
    );
  });

  it("starts from the workflow's version when the record has none, and an owner of none stays none", async () => {
    const made = partsOf({
      records: [record({ status: "running" })],
      pauseMark: { mode: "immediate" },
    });
    await unpause(made);
    expect(made.moves.unpaused).toHaveBeenCalledWith(
      expect.objectContaining({ startedVersion: "7" }),
      { tenantId: "acme", ownerId: undefined },
      { ownerId: undefined, reason: undefined },
    );
    expect(made.turns.threadOwner).not.toHaveBeenCalled();
  });

  it("an operator's anyOwner unpause moves the tree as the thread's owner, the operator the history's", async () => {
    const actor = { id: "sre" };
    const owned = partsOf({
      records: [record({ status: "paused" })],
      pauseMark: { mode: "after-step" },
      threadOwner: { owner: "u1" },
    });
    await unpause(owned, { actor, anyOwner: true });
    expect(owned.turns.threadOwner).toHaveBeenCalledWith("bundle-a", "acme", "thread-1");
    expect(owned.moves.unpaused).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ownerId: "u1", actor, anyOwner: true }),
      { ownerId: "sre", reason: undefined },
    );

    // a thread swept between the check and the read: no owner, never a crash
    const gone = partsOf({
      records: [record({ status: "paused" })],
      pauseMark: { mode: "after-step" },
    });
    await unpause(gone, { actor, anyOwner: true });
    expect(gone.moves.unpaused).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ownerId: undefined }),
      { ownerId: "sre", reason: undefined },
    );
  });
});

describe("#1356: `app.cancel` of a thread", () => {
  const cancel = (made: ReturnType<typeof partsOf>, options: Record<string, unknown> = {}) =>
    cancelThread(made.parts, "thread-1", { tenantId: "acme", ...options });

  it("refuses what is no key's text, admitted as a Cancel", async () => {
    const made = partsOf({ running: true });
    await cancel(made);
    expect(made.requests).toEqual([
      { operation: ExecutionOperation.Cancel, tenantId: "acme", threadId: "thread-1" },
    ]);
    await expect(cancel(partsOf(), { ownerId: "" })).rejects.toThrow(/CancelOptions[\s\S]*ownerId/);
  });

  it("marks every tree here with the cancel's row — its owner and masked reason, none when none — then drops the paused run of a run aborted here", async () => {
    const made = partsOf({ trees: [TREE], running: true, pii: true });
    expect(await cancel(made, { ownerId: "op", reason: "why" })).toStrictEqual({
      cancelled: true,
      isUndoPending: true,
    });
    expect(made.leases.requestCancel).toHaveBeenCalledWith(TREE, {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "cancelling",
      trigger: "cancel",
      actor: "op",
      reason: "<why>",
    });
    expect(made.paused.drop).toHaveBeenCalledWith({ tenantId: "acme", threadId: "thread-1" });
    expect(stopped.paused).not.toHaveBeenCalled();

    const bare = partsOf({ trees: [TREE], running: true });
    await cancel(bare);
    expect(bare.leases.requestCancel).toHaveBeenCalledWith(TREE, {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "cancelling",
      trigger: "cancel",
    });
  });

  it("cancels a run that rests paused here with the options and the masked reason", async () => {
    stopped.paused.mockResolvedValue(true);
    const made = partsOf({ pii: true });
    expect(await cancel(made, { ownerId: "op", reason: "why" })).toStrictEqual({
      cancelled: true,
      isUndoPending: false,
    });
    expect(stopped.paused).toHaveBeenCalledWith(
      made.parts,
      { tenantId: "acme", threadId: "thread-1" },
      undefined,
      { tenantId: "acme", ownerId: "op", reason: "<why>", bound: expect.any(CancelBound) },
    );
    expect(stopped.cancel).not.toHaveBeenCalled();
    expect(made.paused.drop).not.toHaveBeenCalled();
  });

  it("asks another instance otherwise: its answer is the cancel's", async () => {
    stopped.cancel.mockResolvedValue(true);
    const made = partsOf({ pii: true });
    expect(await cancel(made, { ownerId: "op", reason: "why" })).toStrictEqual({
      cancelled: true,
      isUndoPending: false,
    });
    expect(stopped.cancel).toHaveBeenCalledWith(
      made.parts,
      { tenantId: "acme", threadId: "thread-1" },
      { tenantId: "acme", ownerId: "op", reason: "<why>", bound: expect.any(CancelBound) },
    );
    stopped.cancel.mockResolvedValue(false);
    expect(await cancel(partsOf())).toStrictEqual({ cancelled: false, isUndoPending: false });
  });
});

describe("#1626 G2: what a failed command left behind", () => {
  const SECOND = { tenantId: "acme", rootExecutionId: "run-2" };
  const caught = (work: Promise<unknown>): Promise<unknown> =>
    work.catch((error: unknown) => error);

  it("a pause refused by its first tree marked nothing; one refused by a later tree paused the first", async () => {
    const none = partsOf({ trees: [TREE, SECOND], marked: { isCancelRequested: true } });
    expect(leftByChange(await caught(pauseThread(none.parts, "thread-1", {})))).toBe(false);
    const half = partsOf({ trees: [TREE, SECOND] });
    half.leases.markedOf
      .mockResolvedValueOnce({ isCancelRequested: false })
      .mockResolvedValueOnce({ isCancelRequested: true });
    const error = await caught(pauseThread(half.parts, "thread-1", {}));
    expect(error).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(half.leases.requestPause).toHaveBeenCalledTimes(1);
    expect(leftByChange(error)).toBe(true);
    const gone = partsOf({ trees: [TREE, SECOND] });
    const refused = new ExecutionError.Held({ message: "held meanwhile" });
    gone.leases.requestPause.mockResolvedValueOnce(undefined).mockRejectedValueOnce(refused);
    expect(await caught(pauseThread(gone.parts, "thread-1", {}))).toBe(refused);
    expect(leftByChange(refused)).toBe(true);
  });

  it.each([
    ["cancel", cancelThread, "cancel"],
    ["stop", stopThread, "remote"],
  ] as const)(
    "an error of a %s after it was admitted may have marked a tree",
    async (_, run, call) => {
      const made = partsOf();
      const late = new ExecutionError.AlreadyTerminal({ message: "ended meanwhile" });
      stopped[call].mockRejectedValue(late);
      expect(await caught(run(made.parts, "thread-1", {}))).toBe(late);
      expect(leftByChange(late)).toBe(true);
      const foreign = new ExecutionError.ThreadOwnerMismatch({ message: "another's" });
      made.known.mockRejectedValue(foreign);
      expect(await caught(run(made.parts, "thread-1", {}))).toBe(foreign);
      expect(leftByChange(foreign)).toBe(false);
    },
  );

  it("an error of the pass an unpause continued came after the pause was lifted", async () => {
    const made = partsOf({ records: [record({})], pauseMark: { mode: "after-step" } });
    const late = new ExecutionError.AlreadyTerminal({ message: "from a step" });
    made.moves.unpaused.mockRejectedValue(late);
    expect(await caught(unpauseThread(made.parts, "thread-1", { tenantId: "acme" }))).toBe(late);
    expect(leftByChange(late)).toBe(true);
    const refused = await caught(unpauseThread(partsOf().parts, "thread-1", {}));
    expect(refused).toBeInstanceOf(PauseError.NotPaused);
    expect(leftByChange(refused)).toBe(false);
  });
});
