/** #1621 — focused behavioral tests for fork checkpoint loading, counters, places, projection, visits, and rehydration. */
import { describe, expect, it, vi } from "vitest";
import { liveRecordOf } from "../../../src/app/fork-checkpoint.js";
import { countersAfter, knownStepsOf, nodeOfStep } from "../../../src/app/fork-counters.js";
import { isWithin, launchesOfChildren, placesBefore } from "../../../src/app/fork-places.js";
import { stateBefore, writerOf } from "../../../src/app/fork-project.js";
import { rehydrate } from "../../../src/app/fork-rehydrate.js";
import {
  addressableVisits,
  isMainPath,
  resolveVisit,
  stepTargetOf,
} from "../../../src/app/fork-visits.js";
import type { ForkGraph, ForkSource } from "../../../src/app/fork-types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { CompensationStatus } from "../../../src/flow/compensation.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { FileRepository } from "../../../src/infrastructure/file.repository.js";
import { OutboundCallRepository } from "../../../src/infrastructure/outbound-call.repository.js";
import type { ExecutionStepRecord } from "../../../src/flow/runtime/step-records.js";
import { asFixture } from "../../helpers/as-fixture.js";

const errOf = (code: string, lineage: readonly string[] = [code]) => ({
  code,
  name: code,
  message: code,
  lineage,
});

const nodeOf = (
  id: string,
  kind: ComponentKind,
  exits: {
    readonly next?: { readonly to: string };
    readonly cases?: ReadonlyMap<string, { readonly to: string }>;
    readonly errors?: readonly {
      readonly error: typeof Error | typeof LimitError | typeof StepError;
      readonly to: string;
    }[];
  } = {},
) => ({
  id,
  kind,
  fields: [],
  component: { name: id, kind },
  declaration: { kind },
  exits: {
    next: exits.next,
    cases: exits.cases ?? new Map(),
    errors: exits.errors ?? [],
  },
});

import type { ObservabilityMask } from "../../../src/pii/observability-mask.js";
const stepOf = (
  nodeId: string,
  visitNumber = 1,
  more: {
    readonly decision?: string;
    readonly error?: ReturnType<typeof errOf>;
    readonly itemIndex?: number;
    readonly copyNumber?: number;
    readonly kind?: ComponentKind;
  } = {},
): ExecutionStepRecord =>
  asFixture<ExecutionStepRecord>({
    step: {
      nodeId,
      visitNumber,
      component: { name: nodeId, kind: more.kind ?? ComponentKind.Agent },
      itemIndex: more.itemIndex,
      copyNumber: more.copyNumber ?? 1,
    },
    ...(more.decision === undefined ? {} : { decision: more.decision }),
    ...(more.error === undefined ? {} : { error: more.error }),
  });

describe("fork-checkpoint liveRecordOf", () => {
  it("throws when the app has neither executionHistory nor application context", async () => {
    const deps = asFixture<Parameters<typeof liveRecordOf>[0]>({
      executionHistory: undefined,
      contexts: undefined,
    });

    await expect(
      liveRecordOf(deps, asFixture<Parameters<typeof liveRecordOf>[1]>({}), false),
    ).rejects.toThrow("a fork needs an application instance: this app was not built with one");
  });

  it("uses deps.clock and deps.pii.observability when provided, and inlines stored file bytes in arrays", async () => {
    const now = vi.fn(() => new Date("2026-02-01T00:00:00.000Z"));
    const findBytes = vi.fn(({ fileId }: { readonly fileId: string }) =>
      Promise.resolve(fileId === "f-found" ? Buffer.from("abc") : undefined),
    );
    const mask = asFixture<ObservabilityMask>({
      maskValue: vi.fn((v: unknown) => ({ value: v, masked: [] })),
    });
    const noIdFile = { $agbossFile: true, mediaType: "text/plain", inline: "YWJj" };
    const foundFile = { $agbossFile: true, fileId: "f-found", mediaType: "text/plain" };
    const missingFile = { $agbossFile: true, fileId: "f-missing", mediaType: "text/plain" };
    const answers = { findByTenantIdAndRunId: () => Promise.resolve(undefined) };
    const outboundCalls = { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) };
    const container = {
      get: (token: { readonly name?: string }) => {
        if (token.name === FileRepository.name) return { findBytes };
        if (token.name === ExecutionRecordRepository.name) return answers;
        if (token.name === OutboundCallRepository.name) return outboundCalls;
        throw new Error(`unexpected token ${String(token.name)}`);
      },
    };
    const deps = asFixture<Parameters<typeof liveRecordOf>[0]>({
      executionHistory: undefined,
      contexts: { application: { name: "app", version: "1", instanceId: "i" } },
      clock: { now },
      pii: { observability: mask },
      config: { name: "wf", version: "1" },
      graph: { configHash: "h" },
      container,
      checkpointReader: undefined,
    });
    const startInput = [noIdFile, foundFile, missingFile];
    const state = asFixture<Parameters<typeof liveRecordOf>[1]>({
      tenantId: "t1",
      threadId: "th1",
      executionId: "e1",
      rootExecutionId: "e1",
      start: { name: "s", kind: ComponentKind.WorkflowStart },
      startInput,
      scope: {},
      outdatedValues: [],
      steps: [],
      path: [],
      pauses: [],
      compensations: [],
      toolCalls: [],
      retrievals: [],
      children: [],
      spend: { calls: [] },
      contexts: { tenant: { tenantId: "t1" }, execution: {} },
    });

    vi.doMock("../../../src/app/checkpoint-readable.js", () => ({
      keptValuesOf: () =>
        Promise.resolve({
          values: {
            startInput,
            scope: {},
            outdatedValues: [],
            steps: [],
            path: [],
            pauses: [],
            compensations: [],
            toolCalls: [],
            retrievals: [],
            children: [],
            spend: { calls: [] },
          },
          flag: {},
        }),
    }));
    vi.doMock("../../../src/app/execution-history.js", () => ({
      historyRecordOf: (_d: unknown, s: { clock: { now: () => Date }; mask: unknown }) => ({
        tenantId: "t1",
        executionId: "e1",
        startedAt: s.clock.now().toISOString(),
        usedMask: s.mask,
      }),
    }));
    vi.doMock("../../../src/app/history-masked.js", () => ({
      answeredRecordOf: (_d: unknown, _s: unknown, r: unknown) => Promise.resolve(r),
      maskedRecordOf: (_d: unknown, _s: unknown, r: unknown) => r,
    }));

    try {
      vi.resetModules();
      const { liveRecordOf: freshLiveRecordOf } =
        await import("../../../src/app/fork-checkpoint.js");
      const raw = await freshLiveRecordOf(deps, state, true);
      expect(now).toHaveBeenCalled();
      expect(findBytes).toHaveBeenCalledTimes(2);
      expect(findBytes).toHaveBeenCalledWith({ tenantId: "t1", fileId: "f-found" });
      expect(findBytes).toHaveBeenCalledWith({ tenantId: "t1", fileId: "f-missing" });
      expect(raw.input).toEqual([
        noIdFile,
        {
          $agbossFile: true,
          mediaType: "text/plain",
          inline: Buffer.from("abc").toString("base64"),
        },
        missingFile,
      ]);
      expect(asFixture<{ usedMask: unknown }>(raw).usedMask).toBe(mask);

      // without pii or clock, falls back to systemClock and NO_OBSERVABILITY_MASK
      const bareDeps = asFixture<Parameters<typeof liveRecordOf>[0]>({
        ...deps,
        clock: undefined,
        pii: undefined,
      });
      const masked = await freshLiveRecordOf(bareDeps, state, false);
      expect(masked.startedAt).toBeDefined();
      expect(asFixture<{ usedMask: unknown }>(masked).usedMask).toBeDefined();
    } finally {
      vi.doUnmock("../../../src/app/checkpoint-readable.js");
      vi.doUnmock("../../../src/app/execution-history.js");
      vi.doUnmock("../../../src/app/history-masked.js");
    }
  });
});

describe("fork-counters", () => {
  it("nodeOfStep strips copy suffixes only when copy > 0 and node is not itself in graph", () => {
    const graph = asFixture<ForkGraph>({
      nodes: new Map([
        ["a", nodeOf("a", ComponentKind.Agent)],
        ["b#2", nodeOf("b#2", ComponentKind.Agent)],
      ]),
    });

    expect(nodeOfStep(graph, "a#2")).toBe("a");
    expect(nodeOfStep(graph, "b#2")).toBe("b#2");
    expect(nodeOfStep(graph, "#leading")).toBe("#leading");
    expect(nodeOfStep(graph, "plain")).toBe("plain");
  });

  it("handles variant launches, launch: decisions, empty items launches, won groups, and step errors", () => {
    const joinErr = errOf("branch.boom");
    const graph = asFixture<ForkGraph>({
      nodes: new Map([
        ["start", nodeOf("start", ComponentKind.WorkflowStart)],
        ["launcher", nodeOf("launcher", ComponentKind.Router)],
        ["b1", nodeOf("b1", ComponentKind.Agent)],
        ["b2", nodeOf("b2", ComponentKind.WorkflowFinish)],
        ["win", nodeOf("win", ComponentKind.Agent)],
        ["recover", nodeOf("recover", ComponentKind.Action)],
      ]),
      branchNodes: new Set(["b1", "b2"]),
      launches: [
        {
          variant: "v1",
          joinNodeId: "join",
          join: { to: "after" },
          joinErrors: [{ error: Error, to: "recover" }],
          groups: [{ edge: { to: "win" } }],
          launch: { launcher: "launcher", branches: [{ node: "b1" }, { node: "b2" }] },
        },
        {
          variant: undefined,
          joinNodeId: "join2",
          join: { to: "after2" },
          joinErrors: [],
          groups: [],
          launch: { launcher: "start", items: [], branches: [{ node: "b1" }] },
        },
      ],
    });
    const source = asFixture<ForkSource>({ steps: [], compensations: [] });

    // variant launch with launch:b1,b2 decision counts both launched visits, and winning group is joined (not unknown)
    const won = countersAfter(
      source,
      [
        asFixture(stepOf("launcher", 1, { decision: "variant:v1" })),
        asFixture(stepOf("b1", 1)),
        asFixture(stepOf("b2", 1, { kind: ComponentKind.WorkflowFinish })),
      ],
      graph,
      "win",
    );
    expect(won.visits).toEqual({ launcher: 1, b1: 1, b2: 1 });
    // b2 is WorkflowFinish (not a step kind), so only launcher (Router) and b1 (Agent) count as steps
    expect(won.steps).toBe(2);
    expect(won.handledErrors).toEqual([]);

    // non-matching variant decision does not launch
    const notLaunched = countersAfter(
      source,
      [asFixture(stepOf("launcher", 1, { decision: "variant:v2" }))],
      graph,
      "win",
    );
    expect(notLaunched.visits).toEqual({ launcher: 1 });

    // route: decision on variant-less launch does not launch; other:route: does launch
    const routed = countersAfter(
      source,
      [asFixture(stepOf("start", 1, { decision: "route:x" }))],
      graph,
      "win",
    );
    expect(routed.visits).toEqual({ start: 1 });
    const itemsEmpty = countersAfter(
      source,
      [asFixture(stepOf("start", 1, { decision: "other:route:" }))],
      graph,
      "win",
    );
    expect(itemsEmpty.visits).toEqual({ start: 1 });

    // failed launcher step does not treat following steps as its branches
    const errLauncher = countersAfter(
      source,
      [
        asFixture(stepOf("launcher", 1, { decision: "variant:v1", error: joinErr })),
        asFixture(stepOf("b1", 1)),
      ],
      graph,
      "win",
    );
    expect(errLauncher.visits).toEqual({ launcher: 1 });

    // branch error order sorts by itemIndex ?? copyNumber; picks lowest itemIndex (and falls back to copyNumber)
    const withBranchErrors = countersAfter(
      source,
      [
        asFixture(stepOf("launcher", 1, { decision: "variant:v1" })),
        asFixture(stepOf("b1", 1, { error: errOf("branch.late"), itemIndex: 5 })),
        asFixture(stepOf("b1", 2, { error: errOf("branch.early"), itemIndex: 2 })),
      ],
      graph,
      "recover",
    );
    expect(withBranchErrors.handledErrors).toHaveLength(1);
    expect(withBranchErrors.handledErrors[0]?.error.code).toBe("branch.early");
    expect(withBranchErrors.sidePath?.isAfterLimit).toBe(false);

    const byCopy = countersAfter(
      source,
      [
        asFixture(stepOf("launcher", 1, { decision: "variant:v1" })),
        asFixture(stepOf("b1", 1, { error: errOf("copy.late"), copyNumber: 3 })),
        asFixture(stepOf("b1", 2, { error: errOf("copy.early"), copyNumber: 1 })),
      ],
      graph,
      "recover",
    );
    expect(byCopy.handledErrors).toHaveLength(1);
    expect(byCopy.handledErrors[0]?.error.code).toBe("copy.early");

    // unknown step error leaves handledErrors empty
    const unknownErr = countersAfter(
      source,
      [asFixture(stepOf("ghost", 1, { error: joinErr }))],
      graph,
      "after",
    );
    expect(unknownErr.handledErrors).toEqual([]);
    expect(unknownErr.steps).toBe(0);

    // branch step refused before running (LimitError.Steps) does not count, nor unknown branch node
    const refusedBranch = countersAfter(
      source,
      [
        asFixture(stepOf("launcher", 1, { decision: "launch:b1" })),
        asFixture(stepOf("b1", 1, { error: errOf(LimitError.Steps.code) })),
        asFixture(stepOf("ghost-branch", 1)),
      ],
      asFixture<ForkGraph>({ ...graph, branchNodes: new Set(["b1", "b2", "ghost-branch"]) }),
      "win",
    );
    // only launcher (Router) counts: refused branch and unknown branch node do not
    expect(refusedBranch.steps).toBe(1);

    // launch with no entered next, and launch finishing at a winning group, are not unknown
    expect(
      knownStepsOf(
        asFixture<ForkSource>({
          steps: [stepOf("launcher", 1, { decision: "variant:v1" })],
          compensations: [],
        }),
        graph,
      ),
    ).toBe(1);
    expect(
      knownStepsOf(
        asFixture<ForkSource>({
          steps: [stepOf("launcher", 1, { decision: "variant:v1" })],
          compensations: [],
        }),
        graph,
        "win",
      ),
    ).toBe(1);

    // variant-less launch without items distinguishes route:/other:route:/undefined and launch:/other:launch:
    const plainLaunchGraph = asFixture<ForkGraph>({
      nodes: new Map([
        ["start", nodeOf("start", ComponentKind.WorkflowStart)],
        ["b1", nodeOf("b1", ComponentKind.Agent)],
        ["b2", nodeOf("b2", ComponentKind.Agent)],
      ]),
      branchNodes: new Set(["b1", "b2"]),
      launches: [
        {
          variant: undefined,
          joinNodeId: "join",
          join: { to: "after" },
          joinErrors: [],
          groups: [],
          launch: { launcher: "start", branches: [{ node: "b1" }, { node: "b2" }] },
        },
      ],
    });
    expect(
      countersAfter(
        source,
        [asFixture(stepOf("start", 1, { decision: "route:x" }))],
        plainLaunchGraph,
        "after",
      ).visits,
    ).toEqual({ start: 1 });
    expect(
      countersAfter(
        source,
        [asFixture(stepOf("start", 1, { decision: "other:route:" }))],
        plainLaunchGraph,
        "after",
      ).visits,
    ).toEqual({ start: 1, b1: 1, b2: 1 });
    expect(
      countersAfter(source, [asFixture(stepOf("start", 1))], plainLaunchGraph, "after").visits,
    ).toEqual({ start: 1, b1: 1, b2: 1 });
    expect(
      countersAfter(
        source,
        [asFixture(stepOf("start", 1, { decision: "launch:x1,x2" }))],
        plainLaunchGraph,
        "after",
      ).visits,
    ).toEqual({ start: 1, x1: 1, x2: 1 });
    expect(
      countersAfter(
        source,
        [asFixture(stepOf("start", 1, { decision: "other:launch:" }))],
        plainLaunchGraph,
        "after",
      ).visits,
    ).toEqual({ start: 1, b1: 1, b2: 1 });
  });

  it("tracks isAfterLimit across chained handlers, join handlers, skipped compensations, and missing handler component", () => {
    const limitErr = errOf(LimitError.Steps.code, [LimitError.code, LimitError.Steps.code]);
    const stepErr = errOf(StepError.code, [StepError.code]);
    const graph = asFixture<ForkGraph>({
      nodes: new Map([
        ["a", nodeOf("a", ComponentKind.Agent, { errors: [{ error: LimitError, to: "b" }] })],
        ["b", nodeOf("b", ComponentKind.Action, { errors: [{ error: StepError, to: "c" }] })],
        ["c", nodeOf("c", ComponentKind.Action)],
        ["d", nodeOf("d", ComponentKind.Agent, { errors: [{ error: StepError, to: "c" }] })],
        ["l", nodeOf("l", ComponentKind.Router, { errors: [{ error: LimitError, to: "l2" }] })],
        ["l2", nodeOf("l2", ComponentKind.Router)],
        ["m", nodeOf("m", ComponentKind.Agent)],
      ]),
      branchNodes: new Set(["br"]),
      launches: [
        {
          variant: undefined,
          joinNodeId: "j",
          join: { to: "after" },
          joinErrors: [{ error: StepError, to: "c" }],
          groups: [],
          launch: { launcher: "l2", branches: [{ node: "br" }] },
        },
      ],
    });
    const source = asFixture<ForkSource>({
      steps: [],
      compensations: [{ status: CompensationStatus.Skipped, compensator: { name: "c" } }],
    });

    // a hits limit -> b (action on after-limit side path: not counted!) -> c (isAfterLimit preserved because isJoin=false!)
    const chained = countersAfter(
      source,
      [
        asFixture(stepOf("a", 1, { error: limitErr })),
        asFixture(stepOf("b", 1, { error: stepErr })),
      ],
      graph,
      "c",
    );
    expect(chained.sidePath?.isAfterLimit).toBe(true);
    expect(chained.steps).toBe(0);
    // componentOf falls back to bareRecordOf when step is not in source.steps
    expect(chained.handledErrors[0]?.by).toMatchObject({ name: "b", kind: ComponentKind.Action });

    // skipped compensation does not suppress counting action c on a non-limit side path
    const skippedUndo = countersAfter(
      source,
      [asFixture(stepOf("d", 1, { error: stepErr })), asFixture(stepOf("c", 1))],
      graph,
      "m",
    );
    expect(skippedUndo.steps).toBe(2);

    // non-action node on an after-limit side path still counts as a step
    const nonAction = countersAfter(
      source,
      [asFixture(stepOf("a", 1, { error: limitErr })), asFixture(stepOf("m", 1))],
      asFixture<ForkGraph>({
        ...graph,
        nodes: new Map([
          ...graph.nodes,
          [
            "a",
            asFixture<ForkGraph["nodes"] extends ReadonlyMap<string, infer N> ? N : never>(
              nodeOf("a", ComponentKind.Agent, { errors: [{ error: LimitError, to: "m" }] }),
            ),
          ],
        ]),
      }),
      "c",
    );
    expect(nonAction.steps).toBe(1);

    // join failure resets isAfterLimit to false even when launching step was on an after-limit side path
    const resetByJoin = countersAfter(
      source,
      [
        asFixture(stepOf("l", 1, { error: limitErr })),
        asFixture(stepOf("l2", 1, { decision: "launch:br" })),
        asFixture(stepOf("br", 1, { error: stepErr })),
      ],
      graph,
      "c",
    );
    expect(resetByJoin.sidePath?.isAfterLimit).toBe(false);

    // launching on a side path clears sidePath to null
    const clearedByLaunch = countersAfter(
      source,
      [
        asFixture(stepOf("l", 1, { error: limitErr })),
        asFixture(stepOf("l2", 1, { decision: "launch:br" })),
      ],
      graph,
      "after",
    );
    expect(clearedByLaunch.sidePath).toBeNull();
  });

  it("handles unknown launch failure without crashing in countersAfter", () => {
    const graph = asFixture<ForkGraph>({
      nodes: new Map([["l", nodeOf("l", ComponentKind.Router)]]),
      branchNodes: new Set(["br"]),
      launches: [
        {
          variant: undefined,
          joinNodeId: "j",
          join: { to: "after" },
          joinErrors: [],
          groups: [],
          launch: { launcher: "l", branches: [{ node: "br" }] },
        },
      ],
    });
    const out = countersAfter(
      asFixture<ForkSource>({ steps: [], compensations: [] }),
      [asFixture(stepOf("l", 1, { decision: "launch:br" }))],
      graph,
      "elsewhere",
    );
    expect(out.handledErrors).toEqual([]);
  });
});

describe("fork-places", () => {
  it("handles steps missing from graph.nodes, nested isWithin, and launchesOfChildren filtering", () => {
    const graph = asFixture<ForkGraph>({
      nodes: new Map([["start", nodeOf("start", ComponentKind.Agent)]]),
      branchNodes: new Set(),
      launches: [],
    });
    expect(
      placesBefore(asFixture({ steps: [stepOf("unknown-node"), stepOf("start")] }), graph, 2, {
        visits: [undefined],
      }),
    ).toEqual([]);

    const grandMatch = asFixture<Parameters<typeof isWithin>[0]>({
      executionId: "gc",
      launchedBy: { nodeId: "inner", visitNumber: 1 },
      children: [],
    });
    const grandMiss = asFixture<Parameters<typeof isWithin>[0]>({
      executionId: "gm",
      launchedBy: { nodeId: "inner", visitNumber: 1 },
      children: [],
    });
    const c1 = asFixture<Parameters<typeof isWithin>[0]>({
      executionId: "c1",
      launchedBy: { nodeId: "l1", visitNumber: 1 },
      children: [grandMatch],
    });
    const c2 = asFixture<Parameters<typeof isWithin>[0]>({
      executionId: "c2",
      launchedBy: { nodeId: "l2", visitNumber: 1 },
      children: [grandMiss],
    });
    const match = (one: { readonly executionId: string }) => one.executionId === "gc";
    expect(isWithin(c1, match)).toBe(true);
    expect(isWithin(c2, match)).toBe(false);
    expect(launchesOfChildren(asFixture({ children: [c1, c2] }), match)).toEqual([
      { nodeId: "l1", visitNumber: 1 },
    ]);
  });
});

describe("fork-project", () => {
  it("writerOf requires start anchor and supports multi-digit visit numbers", () => {
    expect(writerOf("prefix/a:1/S")).toBeUndefined();
    expect(writerOf("a:12/S")).toBe("a:12");
    expect(writerOf("no-match")).toBeUndefined();
  });

  it("stateBefore keeps the latest writer when scope entries are reversed", () => {
    const graph = asFixture<ForkGraph>({
      nodes: new Map([
        ["a", nodeOf("a", ComponentKind.Agent)],
        ["b", nodeOf("b", ComponentKind.Agent)],
      ]),
      branchNodes: new Set(),
      launches: [],
    });
    const source = asFixture<ForkSource>({
      start: { name: "a" },
      input: null,
      steps: [stepOf("a", 1), stepOf("b", 1)],
      scope: [
        { slot: "S", valueId: "b:1/S", value: "new" },
        { slot: "S", valueId: "a:1/S", value: "old" },
      ],
      outdatedValues: [],
      compensations: [],
    });

    const state = stateBefore(source, graph, { nodeId: "b", visitNumber: 2, index: 2 });
    expect(state.scope.S?.value).toBe("new");
  });
});

describe("fork-visits and fork-rehydrate", () => {
  it("rejects empty nodeId even if present in graph, handles stepTargetOf edge cases, and finds frontier/launch errors", () => {
    const graph = asFixture<ForkGraph>({
      nodes: new Map([
        ["", nodeOf("", ComponentKind.Agent)],
        [
          "a",
          nodeOf("a", ComponentKind.Agent, {
            next: { to: "b" },
            cases: new Map([["foo", { to: "c" }]]),
          }),
        ],
        ["b", nodeOf("b", ComponentKind.Agent, { errors: [{ error: Error, to: "c" }] })],
        ["c", nodeOf("c", ComponentKind.Agent)],
      ]),
      branchNodes: new Set(["br1", "br2", "orphan"]),
      launches: [
        {
          joinNodeId: "j1",
          launch: { launcher: "l1", branches: [{ node: "br1" }] },
        },
        {
          joinNodeId: "j2",
          launch: { launcher: "l2", branches: [{ node: "x" }, { node: "br2" }] },
        },
      ],
    });
    expect(isMainPath(graph, "")).toBe(false);
    expect(stepTargetOf("123")).toEqual({ nodeId: "123" });
    expect(stepTargetOf(":1")).toEqual({ nodeId: "", visit: 1 });
    expect(stepTargetOf("a:2x")).toEqual({ nodeId: "a:2x" });
    expect(stepTargetOf("a:12")).toEqual({ nodeId: "a", visit: 12 });

    // decision without "variant:" prefix follows next, not cases (even with an 8-char prefix before a case key)
    const nonVariant = addressableVisits(
      asFixture<ForkSource>({
        status: ExecutionHistoryStatus.Stopped,
        start: { name: "a" },
        steps: [stepOf("a", 1, { decision: "otherxx:foo" })],
      }),
      graph,
    );
    expect(nonVariant.map((v) => v.nodeId)).toEqual(["a", "b"]);

    // frontier pointing to a branch node is excluded even though it is defined
    const toBranchGraph = asFixture<ForkGraph>({
      ...graph,
      nodes: new Map([
        ...graph.nodes,
        [
          "to-branch",
          asFixture<ForkGraph["nodes"] extends ReadonlyMap<string, infer N> ? N : never>(
            nodeOf("to-branch", ComponentKind.Agent, { next: { to: "br1" } }),
          ),
        ],
      ]),
    });
    expect(
      addressableVisits(
        asFixture<ForkSource>({
          status: ExecutionHistoryStatus.Stopped,
          start: { name: "to-branch" },
          steps: [stepOf("to-branch", 1)],
        }),
        toBranchGraph,
      ).map((v) => v.nodeId),
    ).toEqual(["to-branch"]);

    // unknown last step yields no frontier
    expect(
      addressableVisits(
        asFixture<ForkSource>({
          status: ExecutionHistoryStatus.Stopped,
          start: { name: "a" },
          steps: [stepOf("missing", 1)],
        }),
        graph,
      ),
    ).toEqual([]);

    // finished empty source returns []
    expect(
      addressableVisits(
        asFixture<ForkSource>({
          status: ExecutionHistoryStatus.Finished,
          start: { name: "a" },
          steps: [],
        }),
        graph,
      ),
    ).toEqual([]);

    // node without exits yields no frontier
    const noExits = asFixture<ForkGraph>({
      ...graph,
      nodes: new Map([["a", { ...nodeOf("a", ComponentKind.Agent), exits: undefined }]]),
    });
    expect(
      addressableVisits(
        asFixture<ForkSource>({
          status: ExecutionHistoryStatus.Stopped,
          start: { name: "a" },
          steps: [stepOf("a", 1)],
        }),
        noExits,
      ),
    ).toEqual([{ nodeId: "a", visitNumber: 1, index: 0 }]);

    // error on last step yields error handler frontier
    expect(
      addressableVisits(
        asFixture<ForkSource>({
          status: ExecutionHistoryStatus.Failed,
          start: { name: "b" },
          steps: [stepOf("b", 1, { error: errOf("e") })],
        }),
        graph,
      ).map((v) => v.nodeId),
    ).toEqual(["b", "c"]);

    // resolveVisit picks the right launch for branch/join/orphan
    expect(() => resolveVisit("br2", asFixture<ForkSource>({ steps: [] }), graph)).toThrow(
      expect.objectContaining({ code: "fork.parallel-branch-step", launchedBy: "l2" }),
    );
    expect(() => resolveVisit("j2", asFixture<ForkSource>({ steps: [] }), graph)).toThrow(
      expect.objectContaining({ code: "fork.parallel-branch-step", launchedBy: "l2" }),
    );
    expect(() => resolveVisit("orphan", asFixture<ForkSource>({ steps: [] }), graph)).toThrow(
      expect.objectContaining({ code: "fork.parallel-branch-step", launchedBy: undefined }),
    );
  });

  it("rehydrate rethrows non-RequiredInputMissingError from input check", () => {
    const boomNode = {
      ...nodeOf("a", ComponentKind.Agent),
      get fields(): never {
        throw new Error("unexpected");
      },
    };
    const graph = asFixture<ForkGraph>({
      nodes: new Map([["a", boomNode]]),
      branchNodes: new Set(),
      launches: [],
    });
    const source = asFixture<ForkSource>({
      status: ExecutionHistoryStatus.Finished,
      start: { name: "a" },
      input: null,
      steps: [stepOf("a", 1)],
      scope: [],
      outdatedValues: [],
      compensations: [],
    });

    expect(() => rehydrate(source, graph, "a")).toThrow("unexpected");
  });
});
