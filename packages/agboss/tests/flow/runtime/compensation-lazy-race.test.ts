/**
 * Concurrent first calls to `compensationsOfVisit` must await the full initialization of
 * `visit-entries.ts` instead of returning a half-initialized namespace object through vite-node's
 * circular-dependency shortcut (`compensation.ts` lazy-loads `visit-entries.ts`, which statically
 * imported enums from `compensation.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import type { VisitCompensationSite } from "../../../src/flow/compensation.js";
import type { RuntimeNode } from "../../../src/flow/runtime/graph-model.js";

describe("compensationsOfVisit concurrent first load", () => {
  it("waits until visit-entries is initialized before running entriesOfVisit", async () => {
    vi.resetModules();
    const { Action } = await import("../../../src/index.js");
    const { CompensationEntryStatus, compensationsOfVisit } =
      await import("../../../src/flow/compensation.js");
    const { actionDeclarationOf } = await import("../../../src/flow/analyse/compensation.js");
    const { applicationContextOf } =
      await import("../../../src/flow/context/application-context.js");
    const { ComponentRegistry } = await import("../../../src/flow/registry.js");
    const { bareRecordOf, ComponentKind } = await import("../../../src/flow/runtime/records.js");
    const { seconds } = await import("../../../src/units/index.js");

    @Action({
      timeout: seconds(30),
      name: "lazy-race-refund-action",
      description: "Refunds",
      effect: "idempotent",
    })
    class RefundAction {
      execute(): Promise<void> {
        return Promise.resolve();
      }
    }

    @Action({
      timeout: seconds(30),
      name: "lazy-race-pay-action",
      description: "Pays",
      effect: "idempotent",
      compensateWith: RefundAction,
    })
    class PayAction {
      execute(): Promise<void> {
        return Promise.resolve();
      }
    }

    const declaration = actionDeclarationOf(PayAction);
    if (declaration === undefined) throw new Error("expected PayAction declaration");
    const registry = new ComponentRegistry();
    registry.register(PayAction);
    const id = registry.get("lazy-race-pay-action")?.name;
    if (id === undefined) throw new Error("expected registered PayAction name");
    const node: RuntimeNode = {
      id,
      kind: ComponentKind.Action,
      component: PayAction,
      declaration,
      fields: [],
      exits: { cases: new Map(), routes: new Map(), errors: [], launches: new Map() },
    };
    const now = new Date("2026-01-05T09:00:00.000Z");
    const application = applicationContextOf({
      name: "lazy-race-app",
      version: "1.0.0",
      instanceId: "instance-1",
      startedAt: now,
      profiles: ["test"],
    });
    const siteFor = (executionId: string): VisitCompensationSite => ({
      node,
      entries: [],
      frame: {
        execution: {
          executionId,
          threadId: "t-lazy-race",
          ownerId: undefined,
          signal: new AbortController().signal,
          workflow: {
            type: PayAction,
            name: "lazy-race-workflow",
            version: "1.0.0",
            configHash: "lazy-race-hash",
            startedVersion: "1.0.0",
          },
          tenant: {
            tenantId: "default",
            weight: 1,
            application,
          },
          values: {},
        },
        step: {
          component: {
            type: PayAction,
            ...bareRecordOf("lazy-race-pay-action", ComponentKind.Action),
          },
          nodeId: "lazy-race-pay-action",
          visitNumber: 1,
          idempotencyKey: `${executionId}:lazy-race-pay-action:1`,
          callId: undefined,
          itemIndex: undefined,
          copyNumber: 1,
          toolLoopIteration: undefined,
          validationAttempts: 0,
        },
      },
      scope: {},
      startedAt: now,
      endedAt: now,
    });

    const first = compensationsOfVisit(siteFor("execution-1"));
    const calls: ReturnType<typeof compensationsOfVisit>[] = [first];
    for (let i = 0; i < 60; i += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
      calls.push(compensationsOfVisit(siteFor(`execution-${String(i + 2)}`)));
    }
    const results = await Promise.all(calls);
    for (const result of results)
      expect(result.compensations?.[0]?.status).toBe(CompensationEntryStatus.Open);
  });
});
