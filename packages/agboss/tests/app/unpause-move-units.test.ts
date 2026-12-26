/**
 * #1356 (cancel shard) — the move of `app.unpause` (#1341c), on its own: what it asks of the tree's lease, what ends the tree
 * at the take, the lift of a tree parked at a step boundary and of one frozen at a business pause.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { toldUnpaused, unpausedMove } from "../../src/app/unpause-move.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";

const mocks = vi.hoisted(() => ({
  hasTreeCutShort: vi.fn(),
  continueAgent: vi.fn(),
  currentOutputOf: vi.fn(),
  restedPassOf: vi.fn(),
  heldOutputOf: vi.fn(),
}));
vi.mock("../../src/app/framework-hold.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/framework-hold.js")>()),
  heldOutputOf: (...args: unknown[]) => mocks.heldOutputOf(...args) as unknown,
}));
vi.mock("../../src/run/run-budgets.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readingGraphOf: () => "graph",
}));
vi.mock("../../src/flow/runtime/answered-interrupts.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasTreeCutShort: (...args: unknown[]) => mocks.hasTreeCutShort(...args) as unknown,
}));
vi.mock("../../src/run/continue-agent.js", () => ({
  continueAgent: (...args: unknown[]) => mocks.continueAgent(...args) as unknown,
}));
vi.mock("../../src/app/current-output.js", () => ({
  currentOutputOf: (...args: unknown[]) => mocks.currentOutputOf(...args) as unknown,
}));
vi.mock("../../src/app/tree-expiry.js", () => ({
  restedPassOf: (...args: unknown[]) => mocks.restedPassOf(...args) as unknown,
}));
vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: () => ({ executionId: "run-1" }),
}));

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.hasTreeCutShort.mockResolvedValue(false);
});

const TREE = { tenantId: "acme", rootExecutionId: "run-1" };
const STATE = { runId: "run-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };

interface Options {
  readonly record?: Record<string, unknown> | undefined;
  readonly pauseLifted?: boolean;
  readonly business?: boolean;
  readonly ended?: unknown;
  /** The framework's hold beside the operator's pause (#1458). */
  readonly hold?: { readonly reason: string };
}

function setup(options: Options = {}) {
  const lease = { release: vi.fn(() => Promise.resolve()), signal: new AbortController().signal };
  const record =
    "record" in options
      ? options.record
      : { id: "turn-1", threadId: "thread-1", status: "paused", route: ["a"], costUsd: 2 };
  const turns = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(record)),
    completeIfStatus: vi.fn(() => Promise.resolve(true)),
  };
  const leases = {
    hold: vi.fn(
      (_tree: unknown, _signal: unknown, _take: { reason: string; isTakeover: boolean }) =>
        Promise.resolve(lease),
    ),
    pauseOf: vi.fn(() =>
      Promise.resolve({
        ...(options.pauseLifted === true ? {} : { pause: { mode: "immediate" } }),
        ...(options.hold === undefined ? {} : { hold: options.hold }),
      }),
    ),
    unpause: vi.fn((_tree: unknown, _row: unknown) => Promise.resolve()),
  };
  const deps = {
    turns,
    pause: {
      pauses: {
        findAllByTenantIdAndRunId: undefined,
        findAllByTenantIdAndRootExecutionId: vi.fn(() =>
          Promise.resolve(options.business === true ? [{ status: "pending" }] : []),
        ),
      },
    },
  };
  const admission = {
    check: vi.fn(() => Promise.resolve()),
    under: vi.fn((_lease: unknown) => Promise.resolve()),
  };
  const admissionOf = vi.fn((_root: unknown) => admission);
  const parts = { deps, leases, paused: "paused", admissionOf } as never;
  const hooks = {
    endedAtTake: vi.fn(() => Promise.resolve(options.ended)),
    movesHere: vi.fn(() => Promise.resolve(true)),
    announce: vi.fn(() => Promise.resolve()),
    drained: vi.fn(
      (
        _state: unknown,
        _lease: unknown,
        _pass: { pass: (moving: unknown, signal: AbortSignal) => unknown },
      ) => Promise.resolve("drained"),
    ),
  };
  return { parts, hooks, lease, turns, leases, deps, admission, admissionOf };
}

const call = { signal: new AbortController().signal } as never;

describe("#1356: the move of an unpause", () => {
  it("takes the tree's lease with the call's signal, as the take of a resume", async () => {
    const { parts, hooks, leases } = setup();
    await unpausedMove(parts, hooks as never, STATE, call, {});
    const [tree, signal, take] = leases.hold.mock.calls[0] ?? [];
    expect(tree).toStrictEqual(TREE);
    expect(signal).toBe((call as { signal: AbortSignal }).signal);
    expect(take).toMatchObject({ reason: LeaseTakeoverReason.Resumed, isTakeover: false });
  });

  it("is what a cancel or stop request ended it with, the lease the hook's", async () => {
    const { parts, hooks, lease, turns } = setup({ ended: "ended output" });
    expect(await unpausedMove(parts, hooks as never, STATE, call, {})).toBe("ended output");
    expect(hooks.endedAtTake).toHaveBeenCalledWith(STATE, lease);
    expect(turns.findByTenantIdAndRunId).not.toHaveBeenCalled();
    expect(hooks.drained).not.toHaveBeenCalled();
  });

  it("throws the error that ended it, and releases the lease", async () => {
    const failure = new Error("undo failed");
    const { parts, hooks, lease } = setup({ ended: failure });
    await expect(unpausedMove(parts, hooks as never, STATE, call, {})).rejects.toBe(failure);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("refuses a thread whose root ended, or is gone, as ended, and releases the lease", async () => {
    for (const status of ["answered", "failed", "guarded", "stopped", "cancelled"]) {
      const { parts, hooks, lease } = setup({
        record: { id: "turn-1", threadId: "thread-1", status },
      });
      const error = await unpausedMove(parts, hooks as never, STATE, call, {}).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ExecutionError.AlreadyTerminal);
      expect((error as Error).message).toBe('thread "thread-1" has ended: it cannot be unpaused');
      expect(lease.release).toHaveBeenCalledTimes(1);
    }
    const gone = setup({ record: undefined });
    await expect(
      unpausedMove(gone.parts, gone.hooks as never, STATE, call, {}),
    ).rejects.toBeInstanceOf(ExecutionError.AlreadyTerminal);
    const other = setup({ record: { id: "turn-1", threadId: "thread-2", status: "paused" } });
    await expect(
      unpausedMove(other.parts, other.hooks as never, STATE, call, {}),
    ).rejects.toBeInstanceOf(ExecutionError.AlreadyTerminal);
  });

  it("refuses a tree another unpause lifted while this one waited: NotPaused", async () => {
    const { parts, hooks, lease, leases } = setup({ pauseLifted: true });
    const error = await unpausedMove(parts, hooks as never, STATE, call, {}).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PauseError.NotPaused);
    expect((error as Error).message).toBe('thread "thread-1" is not paused from outside');
    expect(leases.pauseOf).toHaveBeenCalledWith(TREE);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(leases.unpause).not.toHaveBeenCalled();
  });

  describe("a build that may not continue the tree (#1614)", () => {
    const refused = new Error("incompatible");

    it.each([
      ["parked at a step boundary", {}],
      ["at a business pause", { business: true }],
    ])("%s: refused under the lease, nothing lifted", async (_where, options) => {
      const { parts, hooks, lease, leases, turns, admission } = setup(options);
      admission.check.mockRejectedValue(refused);

      await expect(unpausedMove(parts, hooks as never, STATE, call, {})).rejects.toBe(refused);

      expect(leases.hold).toHaveBeenCalledBefore(admission.check);
      expect(leases.unpause).not.toHaveBeenCalled();
      expect(turns.completeIfStatus).not.toHaveBeenCalled();
      expect(hooks.drained).not.toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalledTimes(1);
    });

    it("the build that continues a parked tree is written on it before anything moves, under the lease", async () => {
      const { parts, hooks, lease, leases, turns, admission, admissionOf } = setup();

      await unpausedMove(parts, hooks as never, STATE, call, {});

      expect(admissionOf).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runId: "run-1", tenantId: "acme", threadId: "thread-1" }),
      );
      expect(admission.under).toHaveBeenCalledExactlyOnceWith(lease);
      expect(admission.under).toHaveBeenCalledBefore(turns.completeIfStatus);
      expect(admission.under).toHaveBeenCalledBefore(leases.unpause);
    });

    it("at a business pause it is written only when the tree goes on", async () => {
      const resting = setup({ business: true });
      mocks.restedPassOf.mockResolvedValue(undefined);
      await unpausedMove(resting.parts, resting.hooks as never, STATE, call, {});
      expect(resting.admission.under).not.toHaveBeenCalled();

      const moving = setup({ business: true });
      mocks.restedPassOf.mockResolvedValue({ planned: { pass: vi.fn() }, reason: "answered" });
      await unpausedMove(moving.parts, moving.hooks as never, STATE, call, {});
      expect(moving.admission.under).toHaveBeenCalledExactlyOnceWith(moving.lease);
      expect(moving.admission.under).toHaveBeenCalledBefore(moving.hooks.drained);
    });

    it("on a tree the framework holds too it is not asked: the lift continues nothing", async () => {
      const { parts, hooks, admissionOf } = setup({ hold: { reason: "no-compatible-build" } });
      await unpausedMove(parts, hooks as never, STATE, call, {});
      expect(admissionOf).not.toHaveBeenCalled();
    });
  });

  describe("a tree parked at a step boundary", () => {
    it("goes paused to running, then its mark is cleared, then it continues from its checkpoint under the lease", async () => {
      const { parts, hooks, lease, turns, leases } = setup();
      const order: string[] = [];
      turns.completeIfStatus.mockImplementation(() =>
        Promise.resolve(void order.push("record") as never),
      );
      leases.unpause.mockImplementation(() => Promise.resolve(void order.push("mark")));
      hooks.announce.mockImplementation(() => Promise.resolve(void order.push("announce")));
      hooks.drained.mockImplementation(() => {
        order.push("drain");
        return Promise.resolve("drained");
      });

      expect(
        await unpausedMove(parts, hooks as never, STATE, call, { ownerId: "op", reason: "back" }),
      ).toBe("drained");

      const row = {
        tenantId: "acme",
        threadId: "thread-1",
        toStatus: "running",
        trigger: "unpause",
        actor: "op",
        reason: "back",
      };
      expect(order).toStrictEqual(["record", "mark", "announce", "drain"]);
      expect(turns.completeIfStatus).toHaveBeenCalledWith(
        "turn-1",
        "paused",
        { replyWith: "", status: "running", stopReason: "", route: ["a"], steps: [], costUsd: 2 },
        row,
      );
      expect(leases.unpause).toHaveBeenCalledWith(TREE, row);
      expect(hooks.announce).toHaveBeenCalledWith("unpaused", undefined, STATE, "back");
      const [state, held, pass] = hooks.drained.mock.calls[0] ?? [];
      expect(state).toBe(STATE);
      expect(held).toBe(lease);
      mocks.continueAgent.mockReturnValue("continued");
      const signal = new AbortController().signal;
      expect(pass?.pass("moving", signal)).toBe("continued");
      expect(mocks.continueAgent).toHaveBeenCalledWith(
        { ...STATE, turnId: "turn-1" },
        "moving",
        expect.objectContaining({ signal }),
      );
      expect(lease.release).not.toHaveBeenCalled();
    });

    it("has no actor and no reason on the row when it has none", async () => {
      const { parts, hooks, leases } = setup();
      await unpausedMove(parts, hooks as never, STATE, call, {});
      expect(leases.unpause.mock.calls[0]?.[1]).toStrictEqual({
        tenantId: "acme",
        threadId: "thread-1",
        toStatus: "running",
        trigger: "unpause",
      });
    });

    it("a record the holder that died left running is not written again, the mark is cleared all the same", async () => {
      const { parts, hooks, turns, leases } = setup({
        record: { id: "turn-1", threadId: "thread-1", status: "running" },
      });
      await unpausedMove(parts, hooks as never, STATE, call, {});
      expect(turns.completeIfStatus).not.toHaveBeenCalled();
      expect(leases.unpause).toHaveBeenCalledTimes(1);
    });

    it("releases the lease when the lift fails", async () => {
      const { parts, hooks, lease, leases } = setup();
      leases.unpause.mockRejectedValue(new Error("down"));
      await expect(unpausedMove(parts, hooks as never, STATE, call, {})).rejects.toThrow("down");
      expect(lease.release).toHaveBeenCalledTimes(1);
    });
  });

  describe("a tree frozen while it rests at a business pause", () => {
    const row = {
      tenantId: "acme",
      threadId: "thread-1",
      toStatus: "paused",
      trigger: "unpause",
      actor: "op",
      reason: "back",
    };

    it("is lifted and stays paused when nothing waited for it: its output, the lease released, no record written", async () => {
      const { parts, hooks, lease, leases, turns, deps } = setup({ business: true });
      mocks.restedPassOf.mockResolvedValue(undefined);
      mocks.currentOutputOf.mockResolvedValue("rest output");

      expect(
        await unpausedMove(parts, hooks as never, STATE, call, { ownerId: "op", reason: "back" }),
      ).toBe("rest output");

      expect(leases.unpause).toHaveBeenCalledWith(TREE, row);
      expect(mocks.restedPassOf).toHaveBeenCalledWith(parts, STATE, call, {
        passed: new Set(),
        tried: new Set(),
      });
      expect(mocks.currentOutputOf).toHaveBeenCalledWith(deps, "paused", STATE);
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(turns.completeIfStatus).not.toHaveBeenCalled();
      expect(hooks.drained).not.toHaveBeenCalled();
    });

    it("goes on from its checkpoint when one of its branches was cut short: it was at work, not at rest", async () => {
      const { parts, hooks, lease, turns } = setup({ business: true });
      mocks.hasTreeCutShort.mockResolvedValue(true);

      expect(
        await unpausedMove(parts, hooks as never, STATE, call, { ownerId: "op", reason: "back" }),
      ).toBe("drained");

      expect(mocks.hasTreeCutShort).toHaveBeenCalledExactlyOnceWith("graph", STATE);
      expect(turns.completeIfStatus).toHaveBeenCalledTimes(1);
      expect(hooks.announce).toHaveBeenCalledWith("unpaused", undefined, STATE, "back");
      expect(mocks.restedPassOf).not.toHaveBeenCalled();
      expect(lease.release).not.toHaveBeenCalled();
    });

    it("takes what waited for it — an answer, a deadline — with the rest's own pass under the lease", async () => {
      const { parts, hooks, lease } = setup({ business: true });
      const planned = { resume: "resume", pass: vi.fn() };
      mocks.restedPassOf.mockResolvedValue({ planned, reason: "answered" });

      expect(
        await unpausedMove(parts, hooks as never, STATE, call, { ownerId: "op", reason: "back" }),
      ).toBe("drained");

      expect(hooks.announce).toHaveBeenCalledWith("answered", "resume", STATE);
      expect(hooks.drained).toHaveBeenCalledWith(STATE, lease, planned);
      expect(lease.release).not.toHaveBeenCalled();
    });
  });

  describe("a tree pinned to another build or profile (#1665)", () => {
    it.each([
      ["parked at a step boundary", false, "running"],
      ["frozen at a business pause", true, "paused"],
    ])("%s is lifted only: its own instance goes on with it", async (_name, business, toStatus) => {
      const { parts, hooks, lease, leases } = setup({ business });
      hooks.movesHere.mockResolvedValue(false);
      mocks.currentOutputOf.mockResolvedValue("where it is");

      expect(
        await unpausedMove(parts, hooks as never, STATE, call, { ownerId: "op", reason: "back" }),
      ).toBe("where it is");

      expect(leases.unpause).toHaveBeenCalledWith(TREE, expect.objectContaining({ toStatus }));
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(hooks.announce).not.toHaveBeenCalled();
      expect(hooks.drained).not.toHaveBeenCalled();
      expect(mocks.restedPassOf).not.toHaveBeenCalled();
    });
  });

  describe("an operator's pause lifted on a tree the framework holds too (#1458)", () => {
    const hold = { reason: "no-compatible-build" };
    const row = (toStatus: string) => ({
      tenantId: "acme",
      threadId: "thread-1",
      toStatus,
      trigger: "unpause",
      actor: "op",
      reason: "back",
    });
    const command = { ownerId: "op", reason: "back" };

    it("only the pause is cleared, the status stays Held: the lease released, nothing continues, the held output", async () => {
      const { parts, hooks, lease, leases, turns, deps } = setup({ hold });
      mocks.heldOutputOf.mockResolvedValue("held output");

      expect(await unpausedMove(parts, hooks as never, STATE, call, command)).toBe("held output");

      expect(leases.unpause).toHaveBeenCalledTimes(1);
      expect(leases.unpause).toHaveBeenCalledWith(TREE, row("held"));
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(mocks.heldOutputOf).toHaveBeenCalledWith(deps, STATE, hold);
      expect(turns.completeIfStatus).not.toHaveBeenCalled();
      expect(hooks.announce).not.toHaveBeenCalled();
      expect(hooks.drained).not.toHaveBeenCalled();
      expect(mocks.currentOutputOf).not.toHaveBeenCalled();
    });

    it("at a business pause the rest's output says it is held, with the hold's reason", async () => {
      const { parts, hooks, lease, leases } = setup({ hold, business: true });
      mocks.currentOutputOf.mockResolvedValue({ status: "paused", executionId: "run-1" });

      expect(await unpausedMove(parts, hooks as never, STATE, call, command)).toEqual({
        status: "paused",
        executionId: "run-1",
        isHeld: true,
        holdReason: "no-compatible-build",
      });

      expect(leases.unpause).toHaveBeenCalledWith(TREE, row("held"));
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(mocks.heldOutputOf).not.toHaveBeenCalled();
      expect(hooks.drained).not.toHaveBeenCalled();
    });

    it("at a business pause, the rest's output that is no longer paused is returned as it is", async () => {
      const { parts, hooks } = setup({ hold, business: true });
      const finished = { status: "finished", executionId: "run-1" };
      mocks.currentOutputOf.mockResolvedValue(finished);

      expect(await unpausedMove(parts, hooks as never, STATE, call, command)).toBe(finished);
    });
  });

  it("works when admissionOf is undefined both parked and at a business pause", async () => {
    const parked = setup();
    await expect(
      unpausedMove(
        { ...(parked.parts as object), admissionOf: undefined } as never,
        parked.hooks as never,
        STATE,
        call,
        {},
      ),
    ).resolves.toBe("drained");

    const resting = setup({ business: true });
    mocks.restedPassOf.mockResolvedValueOnce({ planned: { pass: vi.fn() }, reason: "answered" });
    await expect(
      unpausedMove(
        { ...(resting.parts as object), admissionOf: undefined } as never,
        resting.hooks as never,
        STATE,
        call,
        {},
      ),
    ).resolves.toBe("drained");
  });

  it("toldUnpaused emits onExecutionResume with unpauseReason only when provided", async () => {
    const onExecutionResume = vi.fn((_event: unknown) => Promise.resolve());
    const deps = {
      config: { name: "w", version: "1", hash: "h" },
      observer: { onExecutionResume },
    } as never;

    await toldUnpaused(deps, STATE, "back online");
    await toldUnpaused(deps, STATE, undefined);

    expect(onExecutionResume).toHaveBeenCalledTimes(2);
    expect(onExecutionResume.mock.calls[0]?.[0]).toMatchObject({
      reason: "unpaused",
      decision: undefined,
      actor: undefined,
      unpauseReason: "back online",
    });
    const second = onExecutionResume.mock.calls[1]?.[0];
    expect(second).toMatchObject({
      reason: "unpaused",
      decision: undefined,
      actor: undefined,
    });
    expect("unpauseReason" in (second as object)).toBe(false);
  });
});
