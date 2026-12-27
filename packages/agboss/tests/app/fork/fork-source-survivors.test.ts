/** Behavior tests covering edge cases across `fork-graph`, `fork-provenance`, `fork-record-shape`, `fork-source-effects`, `fork-source`, `record-seal`, and `graph-proof`. */
import { describe, expect, it, vi } from "vitest";
import type { BuiltApp } from "../../../src/app/create-app.js";
import { assertSameGraph, workflowsOf } from "../../../src/app/fork-graph.js";
import { provenanceOf } from "../../../src/app/fork-provenance.js";
import { isOfTenant, missingPartOf } from "../../../src/app/fork-record-shape.js";
import * as forkCheckpoint from "../../../src/app/fork-checkpoint.js";
import { sourceEffectsOf } from "../../../src/app/fork-source-effects.js";
import { forkSourceOf, type ForkRecordSources } from "../../../src/app/fork-source.js";
import type { ForkRehydrated } from "../../../src/app/fork-types.js";
import type { RebuiltFork } from "../../../src/app/fork.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { Tool } from "../../../src/components/index.js";
import { Text } from "../../../src/dto/index.js";
import { registerDto } from "../../../src/dto/metadata.js";
import { CostReport } from "../../../src/finops/usage.js";
import type { RuntimeGraph } from "../../../src/flow/runtime/graph-model.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { GraphDeps } from "../../../src/graph/deps.js";
import {
  ExecutionHistoryStatus,
  type ExecutionGraphProof,
  type ExecutionHistoryRecord,
} from "../../../src/infrastructure/execution-history-types.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { exportedRecordOfJson, sealOfRecord } from "../../../src/infrastructure/record-seal.js";
import { graphProofOf } from "../../../src/run/graph-proof.js";
import { executionVersions } from "../../../src/run/versions.js";
import { hours } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const BASE_RECORD: ExecutionHistoryRecord = asFixture<ExecutionHistoryRecord>({
  executionId: "exec-1",
  rootExecutionId: "exec-1",
  threadId: "thread-1",
  tenantId: "tenant-1",
  application: { name: "app", version: "1.0.0", instanceId: "inst-1" },
  workflow: { name: "wf", version: "1.0.0", startedVersion: "1.0.0", configHash: "hash-old" },
  status: ExecutionHistoryStatus.Finished,
  startedAt: new Date("2026-01-01T00:00:00.000Z"),
  start: { name: "start", kind: ComponentKind.WorkflowStart },
  input: null,
  contexts: { tenant: { tenantId: "tenant-1" }, execution: {} },
  feedback: [],
  anomalies: [],
  children: [],
  spend: CostReport.empty(),
  path: [],
  scope: [],
  outdatedValues: [],
  pauses: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  steps: [],
});

const emptyMarks = (): {
  treesOfScope: () => Promise<{ items: { rootExecutionId: string; isErased: boolean }[] }>;
} => ({
  treesOfScope: () => Promise.resolve({ items: [] }),
});

function makeGraphDeps(
  nodes: ReadonlyMap<string, object>,
  extra: Partial<GraphDeps<string>> & {
    readonly version?: string;
    readonly agents?: Record<string, unknown>;
    readonly prompts?: Record<string, unknown>;
    readonly routers?: readonly { readonly name: string; readonly route?: unknown }[];
    readonly guardrails?: {
      inputOf: (id: string) => readonly { guardrail: unknown }[];
      outputOf: (id: string) => readonly { guardrail: unknown }[];
    };
    readonly turns?: BuiltApp["deps"]["turns"];
  } = {},
): BuiltApp["deps"] {
  const { version = "1.0.0", agents = {}, prompts = {}, routers = [], guardrails, ...rest } = extra;
  return asFixture<BuiltApp["deps"]>({
    graph: {
      type: class RootWf {
        readonly tag = "root";
      },
      nodes,
      flow: [],
      starts: [],
      launches: [],
    },
    config: {
      name: "wf",
      version,
      defaults: {},
      agents,
      modelBindings: {},
      profiles: [],
    },
    prompts,
    routers,
    guardrails,
    turns: {
      findByTenantIdAndRunId: () => Promise.resolve(undefined),
      threadOwner: () => Promise.resolve(undefined),
    },
    ...rest,
  });
}

describe("fork-graph edge cases", () => {
  it("detects added, removed, and exits-only changed nodes and sorts changedNodes", () => {
    const deps = makeGraphDeps(
      new Map([
        [
          "z-node",
          {
            id: "z-node",
            kind: ComponentKind.Action,
            component: class Z {
              readonly tag = "z";
            },
            declaration: { options: {} },
            exits: { next: "end" },
          },
        ],
        [
          "a-node",
          {
            id: "a-node",
            kind: ComponentKind.Action,
            component: class A {
              readonly tag = "a";
            },
            declaration: { options: {} },
            exits: { next: "z-node" },
          },
        ],
      ]),
      { version: "1.0.0" },
    );
    const currentProof = graphProofOf(deps);
    const currentHash = executionVersions(deps).configHash;
    const alteredGraph: ExecutionGraphProof = {
      "z-node": { component: currentProof["z-node"]?.component ?? "", exits: "different-exits" },
      "removed-node": { component: "old", exits: "old" },
    };

    const info = workflowsOf(
      {
        ...BASE_RECORD,
        workflow: { ...BASE_RECORD.workflow, version: "1.0.0", configHash: "other-hash" },
        graph: alteredGraph,
      },
      deps,
    );
    expect(info.isChanged).toBe(true);
    expect(info.changedNodes).toEqual(["a-node", "removed-node", "z-node"]);

    // Same configHash ignores record.graph differences, but version difference still sets isChanged
    const sameHashDiffVersion = workflowsOf(
      {
        ...BASE_RECORD,
        workflow: { ...BASE_RECORD.workflow, version: "0.9.0", configHash: currentHash },
        graph: alteredGraph,
      },
      deps,
    );
    expect(sameHashDiffVersion.isChanged).toBe(true);
    expect(sameHashDiffVersion.changedNodes).toEqual([]);
  });

  it("refuses assertSameGraph when a skipped node's exits changed", async () => {
    const deps = makeGraphDeps(
      new Map([
        [
          "step-a",
          {
            id: "step-a",
            kind: ComponentKind.Action,
            component: class A {
              readonly tag = "a";
            },
            declaration: { options: {} },
            exits: { next: "step-b" },
          },
        ],
      ]),
      {
        turns: asFixture<BuiltApp["deps"]["turns"]>({
          findByTenantIdAndRunId: () => Promise.resolve({ configHash: "old-hash" }),
        }),
      },
    );
    const currentProof = graphProofOf(deps);
    const record: ExecutionHistoryRecord = {
      ...BASE_RECORD,
      workflow: { ...BASE_RECORD.workflow, configHash: "old-hash" },
      graph: {
        "step-a": { component: currentProof["step-a"]?.component ?? "", exits: "other-exits" },
      },
      steps: asFixture<ExecutionHistoryRecord["steps"]>([
        { step: { nodeId: "step-a", visitNumber: 1 } },
        { step: { nodeId: "step-b", visitNumber: 1 } },
      ]),
    };
    const state = asFixture<ForkRehydrated>({
      target: { nodeId: "step-b", visitNumber: 1, index: 1 },
    });

    await expect(assertSameGraph(record, deps, state)).rejects.toMatchObject({
      code: "fork.graph-changed",
      nodes: ["step-a"],
    });
  });
});

describe("fork-provenance edge cases", () => {
  const rebuilt = (): RebuiltFork =>
    asFixture<RebuiltFork>({
      source: {
        record: BASE_RECORD,
        workflow: { deps: makeGraphDeps(new Map()), bundle: { toolClasses: [] } },
        kind: "execution-history",
        isRaw: false,
        isVouched: true,
      },
      state: {
        target: { nodeId: "step-a", visitNumber: 1, index: 0 },
        skippedUpstreamSteps: [],
        rehydratedSlots: [],
      },
      masked: { maskedFields: [], redactedFields: [] },
      effects: [],
      memory: undefined,
    });

  it("omits operator unless anyOwner is true and actor is present", () => {
    const withoutAnyOwner = provenanceOf(
      { executionId: "exec-1", fromStep: "step-a", anyOwner: false, actor: { id: "bob" } },
      rebuilt(),
    );
    expect("operator" in withoutAnyOwner).toBe(false);
    expect(withoutAnyOwner.boundaryMode).toBe("live");

    const withoutActor = provenanceOf(
      { executionId: "exec-1", fromStep: "step-a", anyOwner: true },
      rebuilt(),
    );
    expect("operator" in withoutActor).toBe(false);
  });

  it("records appliedOverrides.mocks only for dry runs", () => {
    const mocks = { tools: { "pay-tool": () => 1 } };
    const dry = provenanceOf(
      asFixture({ executionId: "exec-1", fromStep: "step-a", dryRun: true, overrides: { mocks } }),
      rebuilt(),
    );
    expect(dry.appliedOverrides.mocks).toEqual(["tools.pay-tool"]);

    const live = provenanceOf(
      asFixture({ executionId: "exec-1", fromStep: "step-a", dryRun: false, overrides: { mocks } }),
      rebuilt(),
    );
    expect(live.appliedOverrides.mocks).toEqual([]);
  });
});

describe("fork-record-shape edge cases", () => {
  it("handles null values safely and skips context checks when status is running", () => {
    expect(missingPartOf({ ...BASE_RECORD, application: null })).toBe("application");
    expect(isOfTenant({ tenantId: "tenant-1", contexts: { tenant: null } }, "tenant-1")).toBe(true);
    expect(
      missingPartOf({
        ...BASE_RECORD,
        contexts: { tenant: null, execution: {} },
      }),
    ).toBe("contexts");
    expect(
      missingPartOf({
        ...BASE_RECORD,
        contexts: { tenant: {}, execution: null },
      }),
    ).toBe("contexts");
    expect(
      missingPartOf({
        application: { name: "a" },
        workflow: { name: "w" },
        start: { name: "s" },
        status: ExecutionHistoryStatus.Running,
      }),
    ).toBeUndefined();
  });
});

describe("fork-source-effects edge cases", () => {
  class RoIn {
    readonly tag = "ro-in";
  }
  class RoOut {
    readonly tag = "ro-out";
  }
  @Tool({
    name: "ro-tool",
    description: "read only",
    effect: "read-only",
    timeout: hours(1),
    input: RoIn,
    output: RoOut,
  })
  class ReadOnlyTool {
    execute(_input: RoIn): RoOut {
      return new RoOut();
    }
  }

  class RwIn {
    readonly tag = "rw-in";
  }
  class RwOut {
    readonly tag = "rw-out";
  }
  @Tool({
    name: "rw-tool",
    description: "writes",
    effect: "at-least-once",
    reason: "test",
    timeout: hours(1),
    input: RwIn,
    output: RwOut,
  })
  class WriteTool {
    execute(_input: RwIn): RwOut {
      return new RwOut();
    }
  }

  class PlainClass {
    readonly tag = "plain";
  }

  const exitsTo = (to?: string) => ({
    ...(to === undefined ? {} : { next: { to } }),
    cases: new Map(),
    routes: new Map(),
    errors: [],
  });
  const graph = asFixture<RuntimeGraph>({
    nodes: new Map([
      [
        "s0",
        {
          id: "s0",
          declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
          exits: exitsTo("s1"),
        },
      ],
      [
        "s1",
        {
          id: "s1",
          declaration: { kind: ComponentKind.Action, options: { effect: "at-least-once" } },
          exits: exitsTo("s2"),
        },
      ],
      [
        "s2",
        { id: "s2", declaration: { kind: ComponentKind.Workflow, options: {} }, exits: exitsTo() },
      ],
    ]),
    launches: [],
  });

  const record = asFixture<ExecutionHistoryRecord>({
    ...BASE_RECORD,
    steps: [
      { step: { nodeId: "s0", visitNumber: 1, component: { name: "ro-act" } } },
      { step: { nodeId: "s1", visitNumber: 1, component: { name: "rw-act" } } },
      { step: { nodeId: "s2", visitNumber: 1, component: { name: "child-wf" } } },
      { step: { nodeId: "missing", visitNumber: 1, component: { name: "ghost" } } },
    ],
    toolCalls: [
      { step: { nodeId: "s1", visitNumber: 1, component: { name: "ro-tool" } } },
      { step: { nodeId: "s1", visitNumber: 1, component: { name: "rw-tool" } } },
      { step: { nodeId: "s1", visitNumber: 1, component: { name: "Stryker was here" } } },
    ],
    outboundCalls: [
      {
        executionId: "exec-1",
        step: { nodeId: "s1", visitNumber: 1 },
        target: "api",
        operation: "charge",
        businessKeyHash: "bk-1",
        status: OutboundCallStatus.Failed,
      },
      {
        executionId: "other-exec",
        step: { nodeId: "s1", visitNumber: 1 },
        target: "api",
        operation: "ignored",
        businessKeyHash: "bk-2",
        status: OutboundCallStatus.Completed,
      },
    ],
  });

  it("classifies actions, workflows, tools, and outbound calls accurately", () => {
    const state = asFixture<ForkRehydrated>({ target: { nodeId: "s0", visitNumber: 1, index: 2 } });
    const effects = sourceEffectsOf(record, graph, state, [ReadOnlyTool, WriteTool, PlainClass]);

    expect(effects).toEqual([
      {
        step: "s1:1",
        component: "rw-act",
        kind: "action",
        isBeforeFork: true,
        onLiveFork: "may-repeat",
      },
      {
        step: "s2:1",
        component: "child-wf",
        kind: "workflow",
        isBeforeFork: false,
        onLiveFork: "may-repeat",
      },
      {
        step: "s1:1",
        component: "rw-tool",
        kind: "tool",
        isBeforeFork: true,
        onLiveFork: "may-repeat",
      },
      {
        step: "s1:1",
        component: "Stryker was here",
        kind: "tool",
        isBeforeFork: true,
        onLiveFork: "may-repeat",
      },
      {
        step: "s1:1",
        component: "api.charge",
        kind: "outbound-call",
        isBeforeFork: true,
        onLiveFork: "may-repeat",
      },
    ]);

    const defaultTools = sourceEffectsOf({ ...record, outboundCalls: undefined }, graph, state);
    expect(defaultTools.some((e) => e.component === "ro-tool")).toBe(true);
    expect(defaultTools.some((e) => e.kind === "outbound-call")).toBe(false);
  });
});

describe("fork-source edge cases", () => {
  const by = { tenantId: "tenant-1", caller: { ownerId: "ann", anyOwner: false, audit: "ann" } };
  const secret = "seal-secret";

  const makeWorkflow = (overrides: Record<string, unknown> = {}): BuiltApp =>
    asFixture<BuiltApp>({
      deps: {
        config: { name: "wf", version: "1.0.0" },
        contexts: { application: { name: "app", profiles: [] } },
        pii: { fieldKey: secret, isInstanceKey: false },
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
          threadOwner: () => Promise.resolve(undefined),
        },
        ...overrides,
      },
    });

  const sourcesOf = (
    workflow: BuiltApp,
    kept?: ExecutionHistoryRecord,
    marks = emptyMarks(),
  ): ForkRecordSources =>
    asFixture<ForkRecordSources>({
      history: { findByTenantIdAndExecutionId: () => Promise.resolve(kept) },
      workflows: [workflow],
      marks,
    });

  it("handles missing records, duplicate handed-in sources, invalid sibling records, and other-app siblings", async () => {
    const wf = makeWorkflow();
    await expect(
      forkSourceOf(sourcesOf(wf), { executionId: "exec-1", fromStep: "start" }, by),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });

    const dup = await forkSourceOf(
      sourcesOf(wf),
      { executionId: "exec-1", fromStep: "start", records: [BASE_RECORD, BASE_RECORD] },
      by,
    );
    expect(dup.beside).toEqual([]);
    expect(dup.isRaw).toBe(false);
    expect(dup.isVouched).toBe(false);

    const otherApp = {
      ...BASE_RECORD,
      executionId: "exec-other-app",
      application: { ...BASE_RECORD.application, name: "other-app" },
    };
    const withOtherApp = await forkSourceOf(
      sourcesOf(wf),
      { executionId: "exec-1", fromStep: "start", records: [BASE_RECORD, otherApp] },
      by,
    );
    expect(withOtherApp.beside).toEqual([]);

    const brokenSibling = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      executionId: "exec-broken",
      steps: undefined,
    });
    await expect(
      forkSourceOf(
        sourcesOf(wf),
        { executionId: "exec-1", fromStep: "start", records: [BASE_RECORD, brokenSibling] },
        by,
      ),
    ).rejects.toBeInstanceOf(ForkError.InvalidRecord);
  });

  it("uses the vouched copy of a handed-in record and refuses live forks on unknown threads", async () => {
    const wf = makeWorkflow();
    const seal = sealOfRecord(BASE_RECORD, secret, { environment: "base", ownerId: "ann" });
    const withExtra = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      seal,
      extraUntrusted: "dropped",
    });

    const dry = await forkSourceOf(
      sourcesOf(wf),
      { executionId: "exec-1", fromStep: "start", dryRun: true, records: [withExtra] },
      by,
    );
    expect(dry.isVouched).toBe(true);
    expect(dry.ownerId).toBeUndefined();
    expect("extraUntrusted" in dry.record).toBe(false);

    const marks: {
      treesOfScope: () => Promise<{ items: { rootExecutionId: string; isErased: boolean }[] }>;
    } = {
      treesOfScope: () =>
        Promise.resolve({ items: [{ rootExecutionId: "exec-1", isErased: false }] }),
    };
    await expect(
      forkSourceOf(
        sourcesOf(wf, undefined, marks),
        { executionId: "exec-1", fromStep: "start", dryRun: false, records: [withExtra] },
        by,
      ),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });
  });

  it("rejects unknown workflows, non-matching thread owners, and unexpected turn store errors", async () => {
    const otherWf = makeWorkflow({ config: { name: "other-wf", version: "1.0.0" } });
    await expect(
      forkSourceOf(
        sourcesOf(otherWf, BASE_RECORD),
        { executionId: "exec-1", fromStep: "start" },
        by,
      ),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });

    const brokenStore = makeWorkflow({
      turns: {
        findByTenantIdAndRunId: () =>
          Promise.resolve({
            status: "paused",
            workflow: "wf",
            threadId: "thread-1",
            replayOf: "origin-1",
          }),
        threadOwner: () => Promise.reject(new Error("db exploded")),
      },
    });
    await expect(
      forkSourceOf(sourcesOf(brokenStore), { executionId: "exec-1", fromStep: "start" }, by),
    ).rejects.toThrow("db exploded");

    const wrongOwner = makeWorkflow({
      turns: {
        findByTenantIdAndRunId: () =>
          Promise.resolve({ status: "paused", workflow: "wf", threadId: "thread-1" }),
        threadOwner: () => Promise.resolve({ owner: "bob" }),
      },
    });
    await expect(
      forkSourceOf(sourcesOf(wrongOwner), { executionId: "exec-1", fromStep: "start" }, by),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });
  });

  it("enforces running turn errors, validates kept records, and respects anyOwner dry/live rules", async () => {
    const runningWf = makeWorkflow({
      turns: {
        findByTenantIdAndRunId: () =>
          Promise.resolve({ status: "running", workflow: "wf", threadId: "thread-1" }),
        threadOwner: () => Promise.resolve({ owner: "ann" }),
      },
    });
    await expect(
      forkSourceOf(
        sourcesOf(runningWf, { ...BASE_RECORD, status: ExecutionHistoryStatus.Running }),
        { executionId: "exec-1", fromStep: "start" },
        by,
      ),
    ).rejects.toMatchObject({ code: "fork.running-header", executionId: "exec-1" });

    const brokenKept = asFixture<ExecutionHistoryRecord>({ ...BASE_RECORD, steps: undefined });
    await expect(
      forkSourceOf(
        sourcesOf(makeWorkflow(), brokenKept),
        { executionId: "exec-1", fromStep: "start" },
        by,
      ),
    ).rejects.toBeInstanceOf(ForkError.InvalidRecord);

    const operator = {
      tenantId: "tenant-1",
      caller: { ownerId: "op", anyOwner: true, audit: "op" },
    };
    const dryAny = await forkSourceOf(
      sourcesOf(makeWorkflow(), BASE_RECORD),
      { executionId: "exec-1", fromStep: "start", dryRun: true },
      operator,
    );
    expect(dryAny.ownerId).toBeUndefined();

    const liveMarks = {
      treesOfScope: vi.fn(() => Promise.resolve({ items: [] })),
    };
    await expect(
      forkSourceOf(
        sourcesOf(makeWorkflow(), BASE_RECORD, liveMarks),
        { executionId: "exec-1", fromStep: "start", dryRun: false },
        operator,
      ),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });
    expect(liveMarks.treesOfScope).not.toHaveBeenCalled();

    await expect(
      forkSourceOf(
        sourcesOf(makeWorkflow(), BASE_RECORD),
        { executionId: "exec-1", fromStep: "start", dryRun: true },
        by,
      ),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });
  });

  it("preserves replayOf from a paused turn when building a resting source", async () => {
    const spy = vi.spyOn(forkCheckpoint, "liveRecordOf").mockResolvedValueOnce(BASE_RECORD);
    try {
      const pausedWf = makeWorkflow({
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              status: "paused",
              workflow: "wf",
              threadId: "thread-1",
              replayOf: "origin-1",
            }),
          threadOwner: () => Promise.resolve({ owner: "ann" }),
        },
      });
      const resolved = await forkSourceOf(
        sourcesOf(pausedWf),
        { executionId: "exec-1", fromStep: "start", dryRun: true },
        by,
      );
      expect(resolved.record.replayOf).toBe("origin-1");
    } finally {
      spy.mockRestore();
    }
  });

  it("treats a thread that was missing on the initial owner lookup as unknown even if it appears during caller verification", async () => {
    const makeRacedWf = () => {
      let reads = 0;
      return makeWorkflow({
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
          threadOwner: () => Promise.resolve(reads++ === 0 ? undefined : { owner: "ann" }),
        },
      });
    };

    const dry = await forkSourceOf(
      sourcesOf(makeRacedWf(), BASE_RECORD),
      { executionId: "exec-1", fromStep: "start", dryRun: true },
      by,
    );
    expect(dry.ownerId).toBeUndefined();

    await expect(
      forkSourceOf(
        sourcesOf(makeRacedWf(), BASE_RECORD),
        { executionId: "exec-1", fromStep: "start", dryRun: false },
        by,
      ),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });
  });
});

describe("record-seal edge cases", () => {
  it("omits seal property from exportedRecordOfJson when input has no string seal", () => {
    const json = JSON.parse(JSON.stringify(BASE_RECORD)) as unknown;
    const exported = exportedRecordOfJson(json);
    expect("seal" in exported).toBe(false);
    expect(exportedRecordOfJson({ ...(json as object), seal: "s1" }).seal).toBe("s1");
  });
});

describe("graph-proof edge cases", () => {
  it("distinguishes special values, cycles, dates, collections, DTO fields, tool meta, child configs, agents, prompts, routers, and guardrails", () => {
    const proofOfOptions = (options: object, extra = {}) =>
      graphProofOf(
        makeGraphDeps(
          new Map([
            [
              "n",
              {
                id: "n",
                kind: ComponentKind.Action,
                component: () => undefined,
                declaration: { options },
                exits: {},
              },
            ],
          ]),
          extra,
        ),
      ).n?.component;

    expect(proofOfOptions({ v: /a/ })).not.toBe(proofOfOptions({ v: /b/ }));
    expect(proofOfOptions({ v: 1n })).not.toBe(proofOfOptions({ v: 2n }));
    expect(proofOfOptions({ v: Symbol("a") })).not.toBe(proofOfOptions({ v: Symbol("b") }));
    expect(proofOfOptions({ v: Number.NaN })).not.toBe(
      proofOfOptions({ v: Number.POSITIVE_INFINITY }),
    );
    expect(proofOfOptions({ v: 1 })).not.toBe(proofOfOptions({ v: 2 }));
    expect(proofOfOptions({ v: new Date(1000) })).not.toBe(proofOfOptions({ v: new Date(2000) }));
    expect(proofOfOptions({ v: new Map([["a", 1]]) })).not.toBe(
      proofOfOptions({ v: new Map([["a", 2]]) }),
    );
    expect(proofOfOptions({ v: new Set([1]) })).not.toBe(proofOfOptions({ v: new Set([2]) }));
    expect(proofOfOptions({ v: [1] })).not.toBe(proofOfOptions({ v: [2] }));

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(proofOfOptions(cyclic)).not.toBe(proofOfOptions({ self: "" }));

    const makeOneFieldDto = () => {
      class SameDto {
        @Text({ prompt: "one" })
        one!: string;
      }
      return SameDto;
    };
    const makeTwoFieldDto = () => {
      class SameDto {
        @Text({ prompt: "one" })
        one!: string;

        @Text({ prompt: "two" })
        two!: string;
      }
      return SameDto;
    };
    const dtoA = makeOneFieldDto();
    const dtoB = makeTwoFieldDto();
    registerDto(dtoA);
    registerDto(dtoB);
    expect(dtoA.name).toBe(dtoB.name);
    expect(proofOfOptions({ dto: dtoA })).not.toBe(proofOfOptions({ dto: dtoB }));

    const makeTool = (desc: string) => {
      @Tool({
        name: "t",
        description: desc,
        effect: "read-only",
        timeout: hours(1),
        input: dtoA,
        output: dtoA,
      })
      class SameTool {
        execute(_input: InstanceType<typeof dtoA>): InstanceType<typeof dtoA> {
          return new dtoA();
        }
      }
      return SameTool;
    };
    expect(proofOfOptions({ tool: makeTool("a") })).not.toBe(
      proofOfOptions({ tool: makeTool("b") }),
    );

    class Plain {
      readonly tag = "plain";
    }
    expect(proofOfOptions({ plain: Plain })).toBeDefined();
    expect(proofOfOptions({ obj: { nested: 1 } })).not.toBe(proofOfOptions({ obj: { nested: 2 } }));

    expect(proofOfOptions({}, { agents: { n: { model: "a" } } })).not.toBe(
      proofOfOptions({}, { agents: { n: { model: "b" } } }),
    );
    expect(proofOfOptions({}, { prompts: { n: "a" } })).not.toBe(
      proofOfOptions({}, { prompts: { n: "b" } }),
    );
    expect(
      proofOfOptions(
        {},
        {
          routers: [
            { name: "other", route: "a" },
            { name: "n", route: "1" },
          ],
        },
      ),
    ).not.toBe(
      proofOfOptions(
        {},
        {
          routers: [
            { name: "other", route: "a" },
            { name: "n", route: "2" },
          ],
        },
      ),
    );
    expect(
      proofOfOptions(
        {},
        {
          routers: [
            { name: "other", route: "a" },
            { name: "n", route: "1" },
          ],
        },
      ),
    ).toBe(
      proofOfOptions(
        {},
        {
          routers: [
            { name: "other", route: "b" },
            { name: "n", route: "1" },
          ],
        },
      ),
    );

    const guard = (inName: string, outName: string) => ({
      inputOf: () => [{ guardrail: inName }],
      outputOf: () => [{ guardrail: outName }],
    });
    expect(proofOfOptions({}, { guardrails: guard("i1", "o") })).not.toBe(
      proofOfOptions({}, { guardrails: guard("i2", "o") }),
    );
    expect(proofOfOptions({}, { guardrails: guard("i", "o1") })).not.toBe(
      proofOfOptions({}, { guardrails: guard("i", "o2") }),
    );
  });

  it("includes child configSnapshot only for non-self workflow nodes and caches by deps", () => {
    class ChildWf {
      readonly tag = "child";
    }
    const childDepsOf = vi.fn((component: unknown) =>
      component === ChildWf ? makeGraphDeps(new Map(), { version: "2.0.0" }) : undefined,
    );
    const deps = makeGraphDeps(
      new Map([
        [
          "child",
          {
            id: "child",
            kind: ComponentKind.Workflow,
            component: ChildWf,
            declaration: { options: {} },
            exits: {},
          },
        ],
        [
          "act",
          {
            id: "act",
            kind: ComponentKind.Action,
            component: ChildWf,
            declaration: { options: {} },
            exits: {},
          },
        ],
      ]),
      { childDepsOf },
    );
    const first = graphProofOf(deps);
    const second = graphProofOf(deps);
    expect(second).toBe(first);
    expect(childDepsOf).toHaveBeenCalledTimes(1);

    const selfDeps = makeGraphDeps(new Map(), { childDepsOf: vi.fn() });
    const selfNodes = new Map([
      [
        "self",
        {
          id: "self",
          kind: ComponentKind.Workflow,
          component: selfDeps.graph.type,
          declaration: { options: {} },
          exits: {},
        },
      ],
    ]);
    const selfGraph = asFixture<BuiltApp["deps"]>({
      ...selfDeps,
      graph: { ...selfDeps.graph, nodes: selfNodes },
    });
    graphProofOf(selfGraph);
    expect(selfDeps.childDepsOf).not.toHaveBeenCalled();

    const changedChild = makeGraphDeps(
      new Map([
        [
          "child",
          {
            id: "child",
            kind: ComponentKind.Workflow,
            component: ChildWf,
            declaration: { options: {} },
            exits: {},
          },
        ],
      ]),
      { childDepsOf: () => makeGraphDeps(new Map(), { version: "3.0.0" }) },
    );
    expect(graphProofOf(changedChild).child?.component).not.toBe(first.child?.component);
  });
});
