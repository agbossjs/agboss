/** #1665 (ADR-0048): a claimed shadow is held, run for its open variant and ended once, whatever happens to it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltApp } from "../../src/app/create-app.js";
import { reflectedNotCompared } from "../../src/app/ended-run-observers.js";
import { SHADOW_LEASE_TAKE } from "../../src/app/queued-shadow.js";
import { heldShadow, type ShadowHoldParts } from "../../src/application/shadow-hold.js";
import { shadowRunnerOf, type ShadowRunnerParts } from "../../src/application/shadow-runner.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import {
  currentShadowRun,
  notComparedAs,
  type NotComparedReason,
} from "../../src/experiments/shadow-run.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

vi.mock("../../src/app/ended-run-observers.js", () => ({
  reflectedNotCompared: vi.fn(() => Promise.resolve()),
}));

const reflected = vi.mocked(reflectedNotCompared);

beforeEach(() => {
  reflected.mockClear();
});

const SLOT = { key: "slots", slotId: "1", holderInstanceId: "i", expiresAt: new Date(9) };
const SHADOW = { slot: SLOT, sourceExecutionId: "live-1" };
const TENANT = { id: "acme" };
const OPEN = { variantId: "v", status: "active", maxSpendUsd: 2 };
const TREE = { tenantId: "acme", rootExecutionId: "shadow-1" };
const START = Object;

const rowOf = (more: object = {}) =>
  asFixture<QueuedRootExecution>({
    ...{ tenantId: "acme", executionId: "shadow-1", threadId: "t", ownerId: "o", start: "begin" },
    ...{ experimentId: "e", variantId: "v" },
    payload: JSON.stringify({
      input: { text: "hi" },
      contexts: { tenant: TENANT, execution: { a: 1 } },
      shadow: SHADOW,
    }),
    ...more,
  });

interface Rig {
  readonly execute?: () => unknown;
  readonly variants?: readonly object[] | undefined;
  readonly hasRecord?: boolean;
  readonly marks?: object;
  readonly isRenewed?: boolean;
  readonly isFree?: boolean;
  readonly codec?: object;
}

function rig({ execute = () => "done", variants = [OPEN], hasRecord = true, ...more }: Rig = {}) {
  const variantsNow = [...variants];
  const calls = {
    find: vi.fn((_id: string) =>
      Promise.resolve(hasRecord ? { experimentId: "e", variants: variantsNow } : undefined),
    ),
    execute: vi.fn((..._call: unknown[]) => Promise.resolve().then(execute)),
    warn: vi.fn(),
    onDropped: vi.fn(),
    freed: vi.fn(() => Promise.resolve()),
    releasedSlot: vi.fn(() => Promise.resolve()),
    renew: vi.fn(() => Promise.resolve(more.isRenewed ?? true)),
  };
  let look: () => Promise<void> = () => Promise.resolve();
  const lease = {
    signal: new AbortController().signal,
    release: calls.freed,
    afterEachRenewal: (each: () => Promise<void>) => {
      look = each;
    },
  };
  const tryHold = vi.fn(() => Promise.resolve(more.isFree === false ? undefined : lease));
  const run = shadowRunnerOf(
    asFixture<ShadowRunnerParts>({
      infrastructure: {
        experiments: { find: calls.find },
        rateLimits: { renew: calls.renew, release: calls.releasedSlot },
      },
      leases: {
        tryHold,
        markedOf: () => Promise.resolve(more.marks ?? { isCancelRequested: false }),
      },
      log: { warn: calls.warn },
      onDropped: calls.onDropped,
      onVariant: (_row: unknown, work: (app: object) => Promise<unknown>) =>
        work({ execute: calls.execute }),
    }),
  );
  const nodes = new Map([["begin", { kind: ComponentKind.WorkflowStart, component: START }]]);
  const one = asFixture<BuiltApp>({
    deps: { steering: { codec: more.codec }, graph: { nodes, workflow: "orders" } },
  });
  return {
    ...calls,
    tryHold,
    variantsNow,
    renewed: () => look(),
    end: (row = rowOf()) => run(row, one),
    one,
  };
}

const ended = (status: string) => ({ kind: "ended", status });

describe("a shadow that runs", () => {
  it("is a dry run of the live input under its hold, inside its shadow run, and is answered", async () => {
    let inside: unknown;
    const one = rig({ execute: () => (inside = currentShadowRun()) });
    expect(await one.end()).toEqual(ended("answered"));
    const signal: unknown = expect.any(AbortSignal);
    expect(one.execute.mock.calls).toEqual([
      [
        START,
        { text: "hi" },
        {
          ...{ tenant: TENANT, execution: { a: 1 }, threadId: "t", ownerId: "o" },
          ...{ dryRun: true, signal },
        },
      ],
    ]);
    expect(one.execute.mock.calls[0]?.[2]).not.toHaveProperty("deadline");
    expect(inside).toEqual({
      ...{ experimentId: "e", variantId: "v", maxSpendUsd: 2, sourceExecutionId: "live-1" },
      ...{ signal, onShed: one.onDropped },
    });
    expect(one.tryHold).toHaveBeenCalledExactlyOnceWith(TREE, SHADOW_LEASE_TAKE);
    expect(one.freed).toHaveBeenCalledOnce();
    expect(one.releasedSlot).toHaveBeenCalledExactlyOnceWith(SLOT);
    expect(one.warn).not.toHaveBeenCalled();
    expect(reflected).not.toHaveBeenCalled();
  });

  it("keeps the deadline of the live call", async () => {
    const one = rig();
    const contexts = { tenant: TENANT, deadline: { deadline: 77 } };
    await one.end(rowOf({ payload: JSON.stringify({ input: {}, contexts, shadow: SHADOW }) }));
    expect(one.execute.mock.calls[0]?.[2]).toMatchObject({ deadline: 77 });
  });

  it("is stopped at the renewal that finds its variant closed", async () => {
    let signal: AbortSignal | undefined;
    const one = rig({
      execute: async () => {
        signal = currentShadowRun()?.signal;
        await one.renewed();
        const isStoppedEarly = signal?.aborted;
        one.variantsNow[0] = { ...OPEN, status: "aborted-by-guardrail" };
        await one.renewed();
        expect([isStoppedEarly, signal?.aborted]).toEqual([false, true]);
      },
    });
    expect(await one.end()).toEqual(ended("cancelled"));
    expect(reflected.mock.calls.map((call) => call[2])).toEqual(["stopped"]);
    expect(one.warn).not.toHaveBeenCalled();
  });
});

describe("a shadow that is no comparison", () => {
  const endedAs = (reason: NotComparedReason, error?: Error) =>
    rig({
      execute: () => {
        const run = currentShadowRun();
        if (run !== undefined) notComparedAs(run, reason);
        if (error !== undefined) throw error;
      },
    });
  const at = { executionId: "shadow-1", tenantId: "acme" };
  const said = (reason: string, why = "") => [
    "experiment.shadow-not-compared",
    `shadow shadow-1 of e/v is not compared (${reason})${why}`,
    at,
  ];

  it("is said of one that was refused or spent its cap, with its error when it had one", async () => {
    const refused = endedAs("refused", new Error("a tool says nothing of its effect"));
    expect(await refused.end()).toEqual(ended("stopped"));
    expect(refused.warn.mock.calls).toEqual([
      said("refused", ": a tool says nothing of its effect"),
    ]);
    const spent = endedAs("spend_cap");
    expect(await spent.end()).toEqual(ended("stopped"));
    expect(spent.warn.mock.calls).toEqual([said("spend_cap")]);
    expect(reflected.mock.calls).toEqual([
      [refused.one.deps, rowOf(), "refused"],
      [spent.one.deps, rowOf(), "spend_cap"],
    ]);
  });

  it("is not said of one that gave way to live calls", async () => {
    const one = endedAs("rate_limit");
    expect(await one.end()).toEqual(ended("stopped"));
    expect(one.warn).not.toHaveBeenCalled();
    expect(reflected.mock.calls.map((call) => call[2])).toEqual(["rate_limit"]);
  });

  it("is one whose cap was spent before it began", async () => {
    const one = rig({
      execute: () => {
        throw new LimitError.Budget({ message: "over" } as never);
      },
    });
    expect(await one.end()).toEqual(ended("stopped"));
    expect(one.warn.mock.calls[0]?.[1]).toContain("is not compared (spend_cap): ");
  });

  it("is one whose slot ran out while it waited: dropped as stale", async () => {
    const one = rig({ isRenewed: false });
    expect(await one.end()).toEqual(ended("stopped"));
    expect(one.onDropped.mock.calls).toEqual([["stale"]]);
    expect(reflected.mock.calls.map((call) => call[2])).toEqual(["stale"]);
    expect(one.execute).not.toHaveBeenCalled();
    expect([one.freed, one.releasedSlot].map((call) => call.mock.calls.length)).toEqual([1, 1]);
  });
});

describe("a shadow that does not begin", () => {
  it("is put back while another holds its tree", async () => {
    const one = rig({ isFree: false });
    expect(await one.end()).toEqual({ kind: "locked" });
    expect(one.onDropped).not.toHaveBeenCalled();
    expect(one.renew).not.toHaveBeenCalled();
  });

  it("is cancelled when its tree was marked, its slot given back", async () => {
    const one = rig({ marks: { isCancelRequested: true } });
    expect(await one.end()).toEqual(ended("cancelled"));
    expect([one.freed, one.releasedSlot].map((call) => call.mock.calls.length)).toEqual([1, 1]);
    expect(one.onDropped).not.toHaveBeenCalled();
    expect(reflected).not.toHaveBeenCalled();
  });

  it("is cancelled when its variant is closed or gone, or its row names none", async () => {
    const closed = [{ ...OPEN, status: "aborted-by-operator" }];
    const other = [{ ...OPEN, variantId: "w" }];
    for (const one of [
      rig({ variants: closed }),
      rig({ variants: other }),
      rig({ hasRecord: false }),
    ]) {
      expect(await one.end()).toEqual(ended("cancelled"));
      expect(one.execute).not.toHaveBeenCalled();
      expect(one.freed).toHaveBeenCalledOnce();
    }
    const unnamed = rig({ hasRecord: false });
    expect(await unnamed.end(rowOf({ experimentId: undefined }))).toEqual(ended("cancelled"));
    expect(unnamed.find.mock.calls).toEqual([[""]]);
  });

  it("is failed when its row holds no shadow, and unreadable when it holds nothing", async () => {
    const one = rig();
    const live = JSON.stringify({ input: {}, contexts: {} });
    expect(await one.end(rowOf({ payload: live }))).toEqual(ended("failed"));
    expect(await one.end(rowOf({ payload: null }))).toEqual({ kind: "unreadable" });
    expect(await one.end(rowOf({ payload: "no envelope" }))).toEqual({ kind: "unreadable" });
    expect(one.tryHold).not.toHaveBeenCalled();
    expect(one.warn).not.toHaveBeenCalled();
  });

  it("is failed when no build here expands its payload, and left when it could not be read now", async () => {
    const reading = (error: Error) => rig({ codec: { decode: () => Promise.reject(error) } });
    const undecodable = asFixture<Error>(
      Object.create(StoreError.UnknownCompressionCodec.prototype) as object,
    );
    expect(await reading(undecodable).end()).toEqual(ended("failed"));
    await expect(reading(new Error("out of memory")).end()).rejects.toThrow("out of memory");
  });
});

describe("a shadow that fails", () => {
  it("is ended failed, said in the log, with its hold let go", async () => {
    const one = rig({
      execute: () => {
        throw new Error("no such model");
      },
    });
    expect(await one.end()).toEqual(ended("failed"));
    expect(one.warn.mock.calls).toEqual([
      [
        "experiment.shadow-failed",
        "shadow shadow-1 of e/v failed: Error: no such model",
        { executionId: "shadow-1", tenantId: "acme" },
      ],
    ]);
    expect(one.freed).toHaveBeenCalledOnce();
  });

  it("lets its tree go when its slot cannot be read", async () => {
    const one = rig();
    one.renew.mockRejectedValueOnce(new Error("the store is down"));
    expect(await one.end()).toEqual(ended("failed"));
    expect(one.warn.mock.calls[0]?.[1]).toContain("the store is down");
    expect(one.freed).toHaveBeenCalledOnce();
  });
});

describe("the hold of a claimed shadow", () => {
  it("is refused by a name for each reason", async () => {
    const refusalOf = (isFree: boolean, isCancelRequested: boolean) => {
      const lease = { release: () => Promise.resolve() };
      const parts = asFixture<ShadowHoldParts>({
        leases: {
          tryHold: () => Promise.resolve(isFree ? lease : undefined),
          markedOf: () => Promise.resolve({ isCancelRequested }),
        },
        rateLimits: { renew: () => Promise.resolve(false), release: () => Promise.resolve() },
      });
      return heldShadow(parts, rowOf(), { slot: SLOT, isWanted: () => Promise.resolve(true) });
    };
    expect(await refusalOf(false, false)).toBe("locked");
    expect(await refusalOf(true, true)).toBe("cancelled");
    expect(await refusalOf(true, false)).toBe("stale");
  });
});
