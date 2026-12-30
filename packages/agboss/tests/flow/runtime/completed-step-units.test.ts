/**
 * Unit tests for `completed-step.ts` (#1843): re-running a repeatable action once to recover its undo entry.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Action } from "../../../src/index.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import {
  completedForUndo,
  type CompletionSite,
} from "../../../src/flow/runtime/compensation/completed-step.js";
import { claimedSequence } from "../../../src/flow/runtime/compensation/durable-order.js";
import { openedBy } from "../../../src/flow/runtime/compensation/visit-entries.js";
import { enteredUndo, assertUndoing } from "../../../src/flow/runtime/compensation/undo-lease.js";
import { cleanUpSignalOf } from "../../../src/flow/runtime/compensation/undo-timeout.js";
import { handedOverOf, recordedHandOver } from "../../../src/app/handed-over.js";
import { HandOverSite } from "../../../src/infrastructure/execution-audit-log.repository.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { readInput } from "../../../src/flow/runtime/scope.js";
import { valueExitOf, visitWrite } from "../../../src/flow/runtime/visit-write.js";
import { keepStepHold } from "../../../src/flow/context/step-hold.js";
import { components } from "../../../src/app/component-scope.js";
import { currentFrame } from "../../../src/flow/context/frame.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf } from "./fixtures/compensation-entries.js";

vi.mock("../../../src/flow/runtime/compensation/durable-order.js", () => ({
  claimedSequence: vi.fn(() => Promise.resolve(1)),
}));
vi.mock("../../../src/flow/runtime/compensation/visit-entries.js", () => ({
  openedBy: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/undo-lease.js", () => ({
  enteredUndo: vi.fn(),
  assertUndoing: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/undo-timeout.js", () => ({
  cleanUpSignalOf: vi.fn(),
  racedWith: <T>(promise: Promise<T>) => promise,
}));
vi.mock("../../../src/app/handed-over.js", () => ({
  handedOverOf: vi.fn(),
  recordedHandOver: vi.fn((handed: unknown) => handed),
}));
vi.mock("../../../src/flow/runtime/scope.js", () => ({
  readInput: vi.fn(() => ({ fields: { x: 1 }, read: [] })),
}));
vi.mock("../../../src/flow/runtime/visit-write.js", () => ({
  valueExitOf: vi.fn(() => "next"),
  visitWrite: vi.fn(() => ({ scope: { after: true } })),
}));
vi.mock("../../../src/flow/runtime/workflow-keys.js", () => ({
  recordOfComponent: () => ({ name: "book" }),
}));

@Action({
  name: "cs-undo-action",
  description: "Undoes booking",
  effect: "idempotent",
  timeout: seconds(10),
  input: {},
})
class UndoBook {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "cs-book-action",
  description: "Idempotent booking",
  effect: "idempotent",
  timeout: seconds(10),
  input: {},
  compensateWith: UndoBook,
})
class BookAction {
  execute(): Promise<unknown> {
    return Promise.resolve({ ok: true });
  }
}

@Action({
  name: "cs-once-action",
  description: "Non-idempotent action",
  effect: "at-least-once",
  reason: "test",
  timeout: seconds(10),
  input: {},
  compensateWith: UndoBook,
})
class NonRepeatableAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "cs-no-undo-action",
  description: "No undo",
  effect: "idempotent",
  timeout: seconds(10),
  input: {},
})
class NoUndoAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

const leave = vi.fn();
const release = vi.fn();
const clock = new VirtualClock();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(enteredUndo).mockResolvedValue(leave);
  vi.mocked(cleanUpSignalOf).mockReturnValue({
    signal: new AbortController().signal,
    handedOver: new AbortController().signal,
    expired: new AbortController().signal,
    release,
  });
  vi.mocked(openedBy).mockReturnValue(entryOf("opened"));
  vi.mocked(handedOverOf).mockReturnValue(undefined);
});

function siteOf(
  instance: unknown,
  overrides: {
    readonly lease?: unknown;
    readonly observer?: unknown;
    readonly pii?: unknown;
    readonly onReadCalls?: (keys: ReadonlySet<string>) => void;
    readonly spent?: (record: unknown) => void;
    readonly prices?: CompletionSite["prices"];
  } = {},
): CompletionSite {
  return asFixture<CompletionSite>({
    graph: { nodes: new Map(), dtos: new Map(), provenance: {} },
    container: { get: () => instance },
    components: new Map(),
    observer: overrides.observer,
    pii: overrides.pii,
    run: {},
    execution: {
      executionId: "exec-1",
      threadId: "t-1",
      workflow: { name: "wf", version: "1", startedVersion: "1" },
      tenant: { tenantId: "acme" },
      observability: { obs: "base" },
      signal: new AbortController().signal,
      ...(overrides.lease === undefined ? {} : { lease: overrides.lease }),
    },
    clock,
    spent: overrides.spent ?? vi.fn(),
    onReadCalls: overrides.onReadCalls,
    prices: overrides.prices,
  });
}

const stepOf = (
  component: unknown,
  id = "cs-book",
  branch?: { readonly launchId: string; readonly branchIndex: number },
) =>
  asFixture<Parameters<typeof completedForUndo>[1]>({
    node: { id, component, kind: ComponentKind.Action },
    nodeId: id,
    visitNumber: 1,
    copyNumber: 1,
    state: { compensations: [], scope: { orig: true } },
    branch,
  });

describe("completedForUndo", () => {
  it("books a replayed price with the budgets of the tree, once, and is held back by none (#1609)", async () => {
    const bookOnce = vi.fn();
    const spent = vi.fn();
    const record = asFixture<Parameters<CompletionSite["spent"]>[0]>({ costUsd: 0.1 });
    let services: NonNullable<ReturnType<typeof currentFrame>>["services"] | undefined;
    const instance = {
      execute: async () => {
        services = currentFrame()?.services;
        await services?.bookOnce?.(record, [], "key-1");
        return { done: true };
      },
    };

    const prices = asFixture<NonNullable<CompletionSite["prices"]>>({ bookOnce });
    await completedForUndo(siteOf(instance, { spent, prices }), stepOf(BookAction));

    expect(bookOnce).toHaveBeenCalledWith(record, [], "key-1");
    expect(spent).not.toHaveBeenCalled();
    expect(services?.breachIf).toBeUndefined();
  });

  it("a site with no budgets gives the step no booking of its own (#1609)", async () => {
    let services: object | undefined;
    const instance = {
      execute: () => {
        services = currentFrame()?.services;
        return Promise.resolve({ done: true });
      },
    };

    await completedForUndo(siteOf(instance), stepOf(BookAction));

    expect(services).toHaveProperty("reportUsage");
    for (const name of ["bookOnce", "reserveBudget", "countersNow"])
      expect(services).not.toHaveProperty(name);
  });

  it("runs an idempotent action with cancelled signal, reports usage and observer events, reads calls, and releases resources", async () => {
    const spent = vi.fn();
    const onReadCalls = vi.fn();
    const onActionStart = vi.fn();
    const onActionEnd = vi.fn();
    let seenFrame: ReturnType<typeof currentFrame> | undefined;
    const instance = {
      execute: () => {
        seenFrame = currentFrame();
        seenFrame?.services.reportUsage?.(
          asFixture<Parameters<CompletionSite["spent"]>[0]>({
            cost: 1,
          }),
        );
        expect(seenFrame?.services.input?.()).toStrictEqual({ x: 1 });
        expect(seenFrame?.execution.signal.aborted).toBe(true);
        expect(seenFrame?.execution.signal.reason).toBeInstanceOf(ExecutionCancelledError);
        expect(String(seenFrame?.execution.signal.reason)).toContain(
          "execution exec-1 was cancelled: cs-book runs again only for its undo",
        );
        expect(seenFrame?.execution.observability).toStrictEqual({ obs: "pii" });
        expect(seenFrame?.step.component).toStrictEqual({ type: BookAction, name: "book" });
        expect(components.getStore()).toStrictEqual({ name: "cs-book", effect: "idempotent" });
        return Promise.resolve({ done: true });
      },
    };
    const site = siteOf(instance, {
      spent,
      onReadCalls,
      observer: { onActionStart, onActionEnd },
      pii: {
        observability: { obs: "pii" },
        workflowPolicies: {
          withValues: () => ({ withFieldKey: () => ({}) }),
        },
      },
      lease: { scopeKey: "k" },
    });

    const entry = await completedForUndo(site, stepOf(BookAction));

    expect(entry.key).toBe("opened");
    expect(cleanUpSignalOf).toHaveBeenCalledWith(
      site,
      { compensator: "cs-book" },
      expect.anything(),
    );
    expect(onActionStart).toHaveBeenCalledTimes(1);
    expect(onActionEnd).toHaveBeenCalledWith(
      expect.objectContaining({ name: "cs-book", output: { done: true } }),
    );
    expect(spent).toHaveBeenCalledWith({ cost: 1, caller: "action:cs-book" });
    expect(onReadCalls).toHaveBeenCalledTimes(1);
    expect(assertUndoing).toHaveBeenCalledTimes(2);
    expect(claimedSequence).toHaveBeenCalledTimes(1);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(valueExitOf).toHaveBeenCalled();
    expect(visitWrite).toHaveBeenCalled();
    expect(readInput).toHaveBeenCalled();
    const nonBranchVisit = asFixture<Record<string, unknown>>(
      vi.mocked(openedBy).mock.calls[0]?.[0],
    );
    expect("branch" in nonBranchVisit).toBe(false);
  });

  it("handles branch steps, undefined observer/pii/onReadCalls, and undefined output", async () => {
    const site = siteOf({ execute: () => Promise.resolve(undefined) });
    await completedForUndo(site, stepOf(BookAction, "cs-book", { launchId: "l1", branchIndex: 0 }));

    const visit = asFixture<Parameters<typeof openedBy>[0]>(vi.mocked(openedBy).mock.calls[0]?.[0]);
    expect(visit.scope).toStrictEqual({ orig: true });
    expect(visit.branch).toMatchObject({ launchId: "l1", branchIndex: 0 });

    vi.mocked(valueExitOf).mockClear();
    await completedForUndo(site, stepOf(BookAction, "cs-book"));
    const outcome = asFixture<Record<string, unknown>>(vi.mocked(valueExitOf).mock.calls[0]?.[1]);
    expect(outcome).toStrictEqual({ read: [] });
    expect("value" in outcome).toBe(false);
  });

  it("rejects actions without compensateWith, non-idempotent actions, non-actions, and missing opened entry", async () => {
    const site = siteOf({ execute: () => Promise.resolve() });
    await expect(completedForUndo(site, stepOf(NoUndoAction, "no-undo"))).rejects.toThrow(
      "no-undo has no compensateWith action",
    );
    await expect(completedForUndo(site, stepOf(NonRepeatableAction, "once"))).rejects.toThrow(
      'once is "at-least-once": its code is not run again by itself',
    );
    await expect(completedForUndo(siteOf(null), stepOf(BookAction, "bad-null"))).rejects.toThrow(
      "bad-null has no execute(input)",
    );
    await expect(completedForUndo(siteOf({}), stepOf(BookAction, "bad-obj"))).rejects.toThrow(
      "bad-obj has no execute(input)",
    );
    await expect(completedForUndo(siteOf(42), stepOf(BookAction, "bad-num"))).rejects.toThrow(
      "bad-num has no execute(input)",
    );

    vi.mocked(openedBy).mockReturnValueOnce(undefined);
    await expect(completedForUndo(site, stepOf(BookAction, "none-open"))).rejects.toThrow(
      "none-open opened no undo",
    );
  });

  it("translates handed-over errors at the step site and releases even when enteredUndo throws", async () => {
    const handed = asFixture<NonNullable<ReturnType<typeof handedOverOf>>>({
      message: "handed",
    });
    const boom = new Error("boom");
    vi.mocked(handedOverOf).mockReturnValueOnce(handed);
    const site = siteOf({ execute: () => Promise.reject(boom) });

    await expect(completedForUndo(site, stepOf(BookAction))).rejects.toBe(handed);
    expect(recordedHandOver).toHaveBeenCalledWith(handed, HandOverSite.Step, expect.anything());
    expect(leave).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);

    vi.mocked(enteredUndo).mockRejectedValueOnce(new Error("no lease"));
    await expect(completedForUndo(site, stepOf(BookAction))).rejects.toThrow("no lease");
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("rejects when the step raises a hold inside execute", async () => {
    const hold = new Error("step held");
    const onActionStart = vi.fn();
    const onActionEnd = vi.fn();
    const site = siteOf(
      {
        execute: () => {
          keepStepHold(hold);
          return Promise.resolve({ ok: true });
        },
      },
      { observer: { onActionStart, onActionEnd } },
    );
    await expect(completedForUndo(site, stepOf(BookAction))).rejects.toBe(hold);
    expect(onActionEnd).not.toHaveBeenCalled();
  });
});
