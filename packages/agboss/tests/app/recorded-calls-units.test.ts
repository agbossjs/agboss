/**
 * #1843 — the calls in doubt a cancelled tree's undo depends on, when nothing is found of the execution that made them: that
 * is no proof that nothing is owed, so the tree does not end on it.
 */
import { describe, expect, it, vi } from "vitest";
import { Action, CompensationReason } from "../../src/index.js";
import * as cutOffSteps from "../../src/app/compensation/cut-off-steps.js";
import * as treeUndoSites from "../../src/app/compensation/tree-undo-sites.js";
import type { CutOffStep } from "../../src/flow/runtime/compensation/completed-step.js";
import { recordedCallsListed } from "../../src/app/compensation/recorded-calls.js";
import type { TreeUndoSites } from "../../src/app/compensation/tree-undo-sites.js";
import { callKeyDigestUnder } from "../../src/infrastructure/business-key-digest.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { cutOffByCancelKey } from "../../src/flow/runtime/unknown-calls.js";
import { idempotencyKeyOf } from "../../src/flow/context/idempotency.js";
import {
  keepUnknownEffects,
  unknownEffectsOf,
} from "../../src/flow/runtime/compensation/unknown-effects.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" };

@Action({ name: "unit-undo-action", description: "Undoes", effect: "idempotent" })
class UndoAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "unit-pay-action",
  description: "Pays",
  effect: "idempotent",
  compensateWith: UndoAction,
})
class PayAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({ name: "unit-plain-action", description: "No undo", effect: "idempotent" })
class PlainAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

/** A cancelled tree with calls and no checkpoint; `pause`: what keeps checkpoints, when anything does. */
function treeOf(
  status: string,
  pause?: object,
  over: {
    readonly calls?: readonly Record<string, unknown>[];
    readonly graph?: { readonly nodes: ReadonlyMap<string, { readonly component: unknown }> };
    readonly log?: { readonly warn: (code: string) => void };
    readonly config?: { readonly name: string };
  } = {},
) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const defaultCall = {
    ...{ tenantId: "default", executionId: "root-1", name: "charge", idempotencyKey: "call-1" },
    ...{ status, step: { nodeId: "charge-action", visitNumber: 1 } },
  };
  const calls = over.calls ?? [defaultCall];
  const outboundCalls = { findAllByTenantIdAndRootExecutionId: () => Promise.resolve(calls) };
  const sites = asFixture<TreeUndoSites>({
    deps: {
      compensation: { trees, outboundCalls },
      pause,
      graph: over.graph ?? { nodes: new Map() },
      log: over.log ?? { warn: () => undefined },
      config: over.config ?? { name: "order-workflow" },
    },
    state: { runId: "root-1", tenantId: "default", threadId: "t-1" },
  });
  return {
    sites,
    trees,
    listed: async () => (await unknownEffectsOf({ trees, tree: TREE })).effects,
  };
}

const emptySaver = { checkpointer: { list: () => [] } };

describe("#1843: a call in doubt of an execution without a checkpoint", () => {
  it("lists an undoable call as needsUndoByHand instead of hanging or passing as nothing owed", async () => {
    const warnings: string[] = [];
    const { sites, listed } = treeOf("pending", emptySaver, {
      log: { warn: (code) => void warnings.push(code) },
    });

    const byHand = await recordedCallsListed(sites);

    const expected = [
      { name: "charge", callId: "call-1", executionId: "root-1", needsUndoByHand: true },
    ];
    expect(byHand).toEqual(expected);
    expect(await listed()).toEqual(expected);
    expect(warnings).toEqual(["compensation.undo-not-learned"]);
  });

  it("holds as needsUndoByHand even after settling as executed when the checkpoint is missing", async () => {
    const { sites, listed } = treeOf("completed", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "root-1",
          name: "charge",
          idempotencyKey: "call-1",
          status: "completed",
          settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00Z" },
          step: { nodeId: "charge-action", visitNumber: 1 },
        },
      ],
      graph: { nodes: new Map([["charge-action", { component: PayAction }]]) },
      config: { name: "order-workflow" },
    });

    await recordedCallsListed(sites);

    expect(await listed()).toEqual([
      { name: "charge", callId: "call-1", executionId: "root-1", needsUndoByHand: true },
    ]);
  });

  it("a hold-policy notice pending with no checkpoint owes nothing", async () => {
    const { sites, listed } = treeOf("pending", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "root-1",
          name: "hold-notice",
          idempotencyKey: "hold-notice:root-1:epoch-1:initial",
          status: "pending",
          step: { nodeId: "hold-policy", visitNumber: 1 },
        },
      ],
    });

    expect(await recordedCallsListed(sites)).toEqual([]);
    expect(await listed()).toEqual([]);
  });

  it("a call of an action without an undo pending with no checkpoint owes nothing", async () => {
    const { sites, listed } = treeOf("pending", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "root-1",
          name: "notify",
          idempotencyKey: "call-no-undo",
          status: "pending",
          step: { nodeId: "plain-action", visitNumber: 1 },
        },
      ],
      graph: { nodes: new Map([["plain-action", { component: PlainAction }]]) },
      config: { name: "order-workflow" },
    });

    expect(await recordedCallsListed(sites)).toEqual([]);
    expect(await listed()).toEqual([]);
  });

  it("a child with a call in doubt and no checkpoint is held as needsUndoByHand with the child's id and warned", async () => {
    const warnings: string[] = [];
    const { sites, listed } = treeOf("pending", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "child-missing-cp",
          workflow: "child-workflow",
          name: "charge",
          idempotencyKey: "call-child-1",
          status: "completed",
          settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00Z" },
          step: { nodeId: "pay-action", visitNumber: 1 },
        },
      ],
      log: { warn: (code) => void warnings.push(code) },
    });

    const expected = [
      {
        name: "charge",
        callId: "call-child-1",
        executionId: "child-missing-cp",
        needsUndoByHand: true,
      },
    ];
    expect(await recordedCallsListed(sites)).toEqual(expected);
    expect(await listed()).toEqual(expected);
    expect(warnings).toEqual(["compensation.undo-not-learned"]);
  });

  it("a child with no call in doubt and no checkpoint owes nothing", async () => {
    const { sites, listed } = treeOf("completed", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "child-clean",
          name: "charge",
          idempotencyKey: "call-child-clean",
          status: "completed",
          step: { nodeId: "pay-action", visitNumber: 1 },
        },
      ],
    });

    expect(await recordedCallsListed(sites)).toEqual([]);
    expect(await listed()).toEqual([]);
  });

  it("a call already marked needsUndoByHand is not listed again", async () => {
    const { sites, trees, listed } = treeOf("completed", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "root-1",
          name: "charge",
          idempotencyKey: "call-1",
          status: "completed",
          settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00Z" },
          step: { nodeId: "charge-action", visitNumber: 1 },
        },
      ],
    });
    const prior = {
      name: "charge",
      callId: "call-1",
      executionId: "root-1",
      needsUndoByHand: true as const,
    };
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [prior]);

    expect(await recordedCallsListed(sites)).toEqual([]);
    expect(await listed()).toEqual([prior]);
  });

  it("a store that does not answer still rejects for the next sweep", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const outboundCalls = {
      findAllByTenantIdAndRootExecutionId: () => Promise.reject(new Error("store offline")),
    };
    const sites = asFixture<TreeUndoSites>({
      deps: { compensation: { trees, outboundCalls }, pause: emptySaver },
      state: { runId: "root-1", tenantId: "default", threadId: "t-1" },
    });

    await expect(recordedCallsListed(sites)).rejects.toThrow("store offline");
  });

  it("after a secret rotation, a launch branch call made under the previous secret matches only its own branch", async () => {
    const oldSecret = "previous-secret-value";
    const newSecret = "current-secret-value";
    const branch0Key = "root-1:charge-action:1:item-0";
    const branch1Key = "root-1:charge-action:1:item-1";
    const callId = callKeyDigestUnder(oldSecret, {
      tenantId: "default",
      name: "charge",
      idempotencyKey: branch1Key,
    });
    const spy = vi.spyOn(cutOffSteps, "cutOffStepsOf").mockResolvedValueOnce(
      new Map([
        [
          branch0Key,
          asFixture<CutOffStep>({
            node: { id: "charge-action", component: PayAction },
            nodeId: "charge-action",
            visitNumber: 1,
            itemIndex: 0,
            copyNumber: 1,
            state: {},
          }),
        ],
        [
          branch1Key,
          asFixture<CutOffStep>({
            node: { id: "charge-action", component: PayAction },
            nodeId: "charge-action",
            visitNumber: 1,
            itemIndex: 1,
            copyNumber: 1,
            state: {},
          }),
        ],
      ]),
    );
    const siteSpy = vi.spyOn(treeUndoSites, "undoSiteOf").mockReturnValueOnce(
      asFixture<ReturnType<typeof treeUndoSites.undoSiteOf>>({
        execution: { fingerprintKeys: { current: newSecret, previous: oldSecret } },
      }),
    );
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const call = {
      tenantId: "default",
      executionId: "root-1",
      name: "charge",
      idempotencyKey: callId,
      status: "pending",
      step: { nodeId: "charge-action", visitNumber: 1 },
    };
    const outboundCalls = { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([call]) };
    const sites = asFixture<TreeUndoSites>({
      deps: {
        config: { name: "order-workflow", version: "1.0.0" },
        graph: {
          type: "order-workflow",
          nodes: new Map([["charge-action", { id: "charge-action", component: PayAction }]]),
        },
        fingerprintKeys: { current: newSecret, previous: oldSecret },
        compensation: { trees, outboundCalls },
        pause: emptySaver,
      },
      state: { runId: "root-1", tenantId: "default", threadId: "t-1", startedVersion: "1.0.0" },
      checkpoint: { contexts: { tenant: {}, execution: {} } },
      namespaces: new Map([["root-1", ""]]),
      children: new Map(),
      signal: new AbortController().signal,
      lease: {
        scopeKey: "default/root-1",
        tenantId: "default",
        leaseExecutionId: "root-1",
        token: 1,
      },
      reason: CompensationReason.ExecutionCancelled,
    });

    try {
      await recordedCallsListed(sites);
      const { effects } = await unknownEffectsOf({ trees, tree: TREE });
      expect(effects).toEqual([
        { name: "charge", callId, executionId: "root-1", undoOf: branch1Key },
      ]);
    } finally {
      spy.mockRestore();
      siteSpy.mockRestore();
    }
  });

  it("a call that failed for certain is in no doubt: no checkpoint is needed", async () => {
    const { sites, listed } = treeOf("failed", emptySaver);
    await recordedCallsListed(sites);
    expect(await listed()).toEqual([]);
  });

  it("an answered call with a cut-off mark and no checkpoint is held as needsUndoByHand and warned", async () => {
    const warnings: string[] = [];
    const { sites, trees, listed } = treeOf("completed", emptySaver, {
      calls: [
        {
          tenantId: "default",
          executionId: "root-1",
          name: "charge",
          idempotencyKey: "call-answered-marked",
          status: "completed",
          step: { nodeId: "charge-action", visitNumber: 1 },
        },
      ],
      graph: { nodes: new Map([["charge-action", { component: PayAction }]]) },
      log: { warn: (code) => void warnings.push(code) },
    });
    const stepKey = idempotencyKeyOf({
      executionId: "root-1",
      nodeId: "charge-action",
      visitNumber: 1,
    });
    await trees.saveIfAbsentInTree(TREE, cutOffByCancelKey(stepKey), true);

    const expected = [
      {
        name: "charge",
        callId: "call-answered-marked",
        executionId: "root-1",
        needsUndoByHand: true,
      },
    ];
    expect(await recordedCallsListed(sites)).toEqual(expected);
    expect(await listed()).toEqual(expected);
    expect(warnings).toEqual(["compensation.undo-not-learned"]);
  });

  it("an application that keeps no checkpoints ends as it did", async () => {
    const { sites, listed } = treeOf("pending");
    await recordedCallsListed(sites);
    expect(await listed()).toEqual([]);
  });
});
