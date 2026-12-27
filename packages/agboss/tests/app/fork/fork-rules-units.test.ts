/** #1621 — focused behavioral tests for fork overlays, targets, mock checks, raw/masked thread memory, and kept execution calls. */
import { describe, expect, it, vi } from "vitest";
import { Workflow, Ttl } from "../../../src/index.js";
import { ModelProvider } from "../../../src/models/model-provider.decorator.js";
import type { BuiltApp } from "../../../src/app/create-app.js";
import { overlaidWorkflowOf } from "../../../src/app/fork-overlays.js";
import { checkTargets } from "../../../src/app/fork-override-targets.js";
import { checkMockTargets } from "../../../src/app/fork-request.js";
import { forkMemoryOf } from "../../../src/app/fork-thread.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds, usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { onStart } from "../../flow/fixtures/paths.js";
import {
  KitWorkflowStart,
  SentKitWorkflowFinish,
  TakeApprovalKitAction,
} from "../../flow/fixtures/kit.fixture.js";

@ModelProvider({
  name: "priced-overlay-provider",
  model: "vendor-default",
  models: { small: "vendor-small-id" },
  timeout: seconds(30),
  maxStreamDuration: seconds(60),
  cost: {
    kind: "from-prices",
    prices: { "vendor-small-id": { inputPerMillion: usd(1), outputPerMillion: usd(2) } },
  },
})
class PricedOverlayProvider {
  complete(): Promise<never> {
    return Promise.reject(new Error("unused"));
  }
}

@ModelProvider({
  name: "unpriced-overlay-provider",
  model: "free-default",
  timeout: seconds(30),
  maxStreamDuration: seconds(60),
})
class UnpricedOverlayProvider {
  complete(): Promise<never> {
    return Promise.reject(new Error("unused"));
  }
}

class NotAProvider {
  readonly kind = "none";
}

@Workflow({
  name: "rules-child-wf",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.Forever,
  flow: [onStart(KitWorkflowStart).toAction(TakeApprovalKitAction).toFinish(SentKitWorkflowFinish)],
})
class RulesChildWf {}

@Workflow({
  name: "rules-parent-wf",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.Forever,
  flow: [onStart(KitWorkflowStart).toWorkflow(RulesChildWf).toFinish(SentKitWorkflowFinish)],
})
class RulesParentWf {}

const builtOf = (
  type: new () => object,
  more: {
    readonly bundle?: Record<string, unknown>;
    readonly hasTool?: (name: string) => boolean;
    readonly onOver?: () => void;
  } = {},
): BuiltApp => {
  const captured: { bundle?: Record<string, unknown> } = {};
  return asFixture<BuiltApp>({
    bundle: {
      graph: {
        type,
        nodes: new Map([
          ["start", { id: "start", kind: ComponentKind.WorkflowStart }],
          ["act", { id: "act", kind: ComponentKind.Action }],
        ]),
      },
      config: { agents: { writer: { model: "base-model" } } },
      prompts: { writer: "Base prompt" },
      routers: [],
      modelProviders: [PricedOverlayProvider, UnpricedOverlayProvider],
      ...more.bundle,
    },
    deps: {
      overlaidWith: (bundle: Record<string, unknown>) => {
        captured.bundle = bundle;
        return Promise.resolve({ overlaidBundle: bundle });
      },
    },
    over: (bundle: Record<string, unknown>, deps: Record<string, unknown>) => {
      more.onOver?.();
      return asFixture<BuiltApp>({ bundle, deps, captured });
    },
    app: { hasTool: more.hasTool ?? (() => false) },
  });
};

describe("overlaidWorkflowOf", () => {
  it("returns the same workflow when overrides hold empty maps", async () => {
    const wf = builtOf(RulesChildWf);

    expect(await overlaidWorkflowOf(wf, [wf], { prompts: {}, models: {} })).toBe(wf);
  });

  it("refuses a class that is not a @ModelProvider by name", async () => {
    const wf = builtOf(RulesChildWf);

    await expect(
      overlaidWorkflowOf(wf, [wf], {
        models: { writer: { model: "m", modelProvider: NotAProvider as never } },
      }),
    ).rejects.toMatchObject({
      code: "fork.unknown-override-target",
      overrideKind: "modelProvider",
      target: "NotAProvider",
    });
  });

  it("overrides unpriced/priced providers, alias names, uses without a provider, arbiters and model guardrails only", async () => {
    const modelGuard = {
      name: "mg",
      kind: "model",
      model: "g0",
      modelProvider: "unpriced-overlay-provider",
    };
    const codeGuard = { name: "cg", kind: "code" };
    // collides with agent "writer": must stay untouched because it is a code guardrail
    const collidingCodeGuard = { name: "writer", kind: "code" };
    const childOver = vi.fn();
    const child = builtOf(RulesChildWf, {
      onOver: childOver,
      bundle: {
        config: {
          agents: {
            writer: { model: "w0", modelProvider: "unpriced-overlay-provider" },
            bare: { model: "b0" },
            priced: { model: "p0", modelProvider: "priced-overlay-provider" },
          },
        },
        prompts: { writer: "p", bare: "b", priced: "r" },
        arbiters: [{ name: "arb", model: "a0" }],
        guardrails: {
          guardrails: [modelGuard, codeGuard, collidingCodeGuard],
          byElement: new Map([
            ["writer", { input: [modelGuard], output: [codeGuard, collidingCodeGuard] }],
          ]),
        },
        providerOverlays: undefined,
        modelProviders: [TestModelProvider],
      },
    });
    const parent = builtOf(RulesParentWf, {
      bundle: {
        config: { agents: {} },
        prompts: {},
        arbiters: undefined,
        guardrails: undefined,
      },
    });

    const out = await overlaidWorkflowOf(parent, [parent, child], {
      models: {
        // override provider beats use provider and resolves alias via modelNamedBy
        writer: { model: "small", modelProvider: PricedOverlayProvider },
        // no provider on either side keeps { ...use, model }
        bare: { model: "b1" },
        // unpriced provider marks unpriced: true
        priced: { model: "p1", modelProvider: UnpricedOverlayProvider },
        arb: { model: "a1" },
        mg: { model: "g1" },
      },
    });

    expect(out.bundle.graph.type).toBe(RulesParentWf);
    expect(childOver).not.toHaveBeenCalled();
    expect(out.bundle.arbiters).toBeUndefined();
    expect(out.bundle.guardrails).toBeUndefined();

    const overlaidChild = (
      await overlaidWorkflowOf(child, [parent, child], {
        models: {
          writer: { model: "small", modelProvider: PricedOverlayProvider },
          bare: { model: "b1" },
          priced: { model: "p1", modelProvider: UnpricedOverlayProvider },
          arb: { model: "a1" },
          mg: { model: "g1" },
        },
      })
    ).bundle;
    expect(overlaidChild.config.agents.writer).toMatchObject({
      model: "vendor-small-id",
      modelProvider: "priced-overlay-provider",
      unpriced: undefined,
    });
    expect(overlaidChild.config.agents.bare).toEqual({ model: "b1" });
    expect(overlaidChild.config.agents.priced).toMatchObject({
      model: "p1",
      modelProvider: "unpriced-overlay-provider",
      unpriced: true,
    });
    expect(overlaidChild.arbiters).toEqual([{ name: "arb", model: "a1" }]);
    expect(overlaidChild.guardrails?.guardrails).toEqual([
      { ...modelGuard, model: "g1", unpriced: true },
      codeGuard,
      collidingCodeGuard,
    ]);
    expect(overlaidChild.guardrails?.byElement.get("writer")).toEqual({
      input: [{ ...modelGuard, model: "g1", unpriced: true }],
      output: [codeGuard, collidingCodeGuard],
    });
    expect(overlaidChild.modelProviders).toContain(PricedOverlayProvider);
    expect(overlaidChild.modelProviders).toContain(UnpricedOverlayProvider);
  });

  it("ignores missing child workflows in the workflows list", async () => {
    const parent = builtOf(RulesParentWf);

    const out = await overlaidWorkflowOf(parent, [parent], { models: { writer: "m2" } });

    expect(out.bundle.config.agents.writer).toEqual({ model: "m2" });
  });
});

describe("checkTargets", () => {
  it("accepts arbiters and model guardrails, rejects code guardrails, and handles missing lists", () => {
    const wf = builtOf(RulesChildWf, {
      bundle: {
        arbiters: [{ name: "arb", model: "a" }],
        guardrails: {
          guardrails: [
            { name: "mg", kind: "model" },
            { name: "cg", kind: "code" },
          ],
          byElement: new Map(),
        },
      },
    });
    const bare = builtOf(RulesChildWf, { bundle: { arbiters: undefined, guardrails: {} } });

    expect(() => {
      checkTargets({ models: { arb: "x", mg: "y" } }, [wf]);
    }).not.toThrow();
    expect(() => {
      checkTargets({ models: { cg: "z" } }, [wf]);
    }).toThrow(ForkError.UnknownOverrideTarget);
    expect(() => {
      checkTargets({ models: { "Stryker was here": "z" } }, [wf]);
    }).toThrow(ForkError.UnknownOverrideTarget);
    expect(() => {
      checkTargets({ models: { arb: "x" } }, [bare]);
    }).toThrow(ForkError.UnknownOverrideTarget);
  });
});

describe("checkMockTargets", () => {
  it("matches tools across the tree, rejects non-action nodes as actions, and skips missing children", () => {
    const child = builtOf(RulesChildWf, { hasTool: (name) => name === "child-tool" });
    const parent = builtOf(RulesParentWf, { hasTool: () => false });

    expect(() => {
      checkMockTargets({ tools: { "child-tool": 1 } }, parent, [parent, child]);
    }).not.toThrow();
    expect(() => {
      checkMockTargets({ actions: { start: 1 } }, parent, [parent]);
    }).toThrow(ForkError.UnknownOverrideTarget);
    expect(() => {
      checkMockTargets({ actions: { "Stryker was here": 1 } }, parent, [parent]);
    }).toThrow(ForkError.UnknownOverrideTarget);
    expect(() => {
      checkMockTargets({ actions: { act: 1 } }, parent, [parent]);
    }).not.toThrow();
  });
});

describe("forkMemoryOf", () => {
  it("copies only earlier finished turns for a raw source and skips createThread when none exist", async () => {
    const { InMemoryExecutionRecordRepository } =
      await import("../../../src/infrastructure/execution-record.repository.js");
    const createThread = vi.spyOn(InMemoryExecutionRecordRepository.prototype, "createThread");
    const append = vi.spyOn(InMemoryExecutionRecordRepository.prototype, "append");
    const now = vi.fn(() => new Date("2026-01-01T00:00:00.000Z"));
    const turnBase = {
      tenantId: "t",
      threadId: "th",
      workflow: "wf",
      createdAt: "2026-01-01T00:00:00.000Z",
      stopReason: "",
      route: [],
      steps: [],
      costUsd: 0,
      promptVersion: "v1",
      modelVersion: "m1",
      replayOf: null,
      configVersion: "1.0.0",
      configHash: "h",
    };
    const rawTurns = [
      { ...turnBase, id: "id-0", runId: "t0", status: "answered", task: "s0", replyWith: "r0" },
      { ...turnBase, id: "id-1", runId: "t1", status: "running", task: "s1", replyWith: "" },
      { ...turnBase, id: "id-2", runId: "src", status: "answered", task: "s2", replyWith: "r2" },
      { ...turnBase, id: "id-3", runId: "t3", status: "answered", task: "s3", replyWith: "r3" },
    ];
    const sourceOf = (lastTurns: readonly unknown[], clock?: unknown) =>
      asFixture<Parameters<typeof forkMemoryOf>[0]>({
        isRaw: true,
        record: { tenantId: "t", threadId: "th", executionId: "src" },
        workflow: {
          deps: {
            config: { name: "wf", agents: {}, defaults: { uncompactedTurns: 1 } },
            graph: { nodes: new Map() },
            clock,
            turns: { lastTurns: () => Promise.resolve(lastTurns) },
          },
        },
      });
    const history = asFixture<ExecutionHistoryRepository>({
      findAllByTenantIdAndThreadId: () => Promise.resolve([]),
    });

    try {
      const memory = await forkMemoryOf(sourceOf(rawTurns, { now }), history, false);
      expect(memory).toBeDefined();
      expect(createThread).toHaveBeenCalledTimes(1);
      expect(append).toHaveBeenCalledTimes(1);
      expect(append).toHaveBeenCalledWith(rawTurns[0]);
      expect(now).toHaveBeenCalled();

      createThread.mockClear();
      append.mockClear();
      const empty = await forkMemoryOf(sourceOf([rawTurns[2]]), history, false);
      expect(empty).toBeUndefined();
      expect(createThread).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    } finally {
      createThread.mockRestore();
      append.mockRestore();
    }
  });

  it("refuses a live fork by default when an earlier kept turn has a masked value in output", async () => {
    const earlier = asFixture<ExecutionHistoryRecord>({
      executionId: "prev-1",
      tenantId: "t",
      threadId: "th",
      status: ExecutionHistoryStatus.Finished,
      start: { name: "s" },
      finish: { name: "f" },
      input: { plain: "ok" },
      output: { email: "<email>" },
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    const source = asFixture<Parameters<typeof forkMemoryOf>[0]>({
      isRaw: false,
      beside: [earlier],
      record: {
        executionId: "src",
        tenantId: "t",
        threadId: "th",
        startedAt: "2026-01-02T00:00:00.000Z",
      },
      workflow: { deps: { config: { name: "wf" } } },
    });
    const history = asFixture<ExecutionHistoryRepository>({
      findAllByTenantIdAndThreadId: () => Promise.resolve([]),
    });

    await expect(forkMemoryOf(source, history, true)).rejects.toMatchObject({
      kind: "surrogate-live-refused",
      fields: ["thread.prev-1.output.email"],
    });
  });
});

describe("keptExecutionCallsOf", () => {
  it("delegates recordFeedback and forwards withProfile to forkIn only when provided", async () => {
    vi.resetModules();
    const forkIn = vi.fn<(sources: Record<string, unknown>, req: unknown) => Promise<string>>(() =>
      Promise.resolve("forked"),
    );
    const recordFeedback = vi.fn(() => Promise.resolve("fb"));
    const feedbackCallOf = vi.fn(() => ({ recordFeedback }));
    vi.doMock("../../../src/app/fork.js", () => ({ forkIn }));
    vi.doMock("../../../src/application/execution-feedback.js", () => ({ feedbackCallOf }));
    const { keptExecutionCallsOf } =
      await import("../../../src/application/kept-execution-calls.js");

    const surface = {
      executionHistory: { id: "hist" },
      executionLeases: { id: "leases" },
      auditLog: { id: "audit" },
      actorKeyring: { id: "keys" },
      outboundCalls: { id: "out" },
      idGenerator: { newThreadId: () => "th-1" },
    };
    const workflows = [{ id: "wf" }];
    const settled = <T>(call: () => Promise<T>) => call();
    const executeOn = () => vi.fn();
    const withProfile = vi.fn();

    const callsWith = keptExecutionCallsOf(
      { surface, workflows, settled, executeOn, withProfile } as never,
      () => ({ execute: vi.fn() }),
    );
    expect(feedbackCallOf).toHaveBeenCalledWith({
      history: surface.executionHistory,
      workflows,
    });
    await callsWith.recordFeedback({} as never);
    expect(recordFeedback).toHaveBeenCalledTimes(1);
    await callsWith.fork({ executionId: "e", fromStep: "s" });
    expect(forkIn).toHaveBeenLastCalledWith(expect.objectContaining({ withProfile }), {
      executionId: "e",
      fromStep: "s",
    });

    const callsWithout = keptExecutionCallsOf(
      { surface, workflows, settled, executeOn } as never,
      () => ({ execute: vi.fn() }),
    );
    await callsWithout.fork({ executionId: "e", fromStep: "s" });
    const secondSources = forkIn.mock.calls.at(-1)?.[0];
    expect(secondSources).not.toHaveProperty("withProfile");

    vi.doUnmock("../../../src/app/fork.js");
    vi.doUnmock("../../../src/application/execution-feedback.js");
  });
});
