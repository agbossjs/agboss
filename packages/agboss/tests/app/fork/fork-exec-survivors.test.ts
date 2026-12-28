/** Behavior tests covering edge cases across `fork-effects`, `fork-line`, `fork-live`, `fork-profile`, `fork-replay`, `fork-skipped`, `fork-surrogates`, `fork`, and `fork-run`. */
import { describe, expect, it, vi } from "vitest";
import type { BuiltApp } from "../../../src/app/create-app.js";
import { effectsOfFork, reachableNodes } from "../../../src/app/fork-effects.js";
import { assertNotUndone, OPEN_TURNS, type ForkLine } from "../../../src/app/fork-line.js";
import {
  assertLiveForkable,
  assertStillForkable,
  type LiveForkParts,
} from "../../../src/app/fork-live.js";
import { profileTargetOf } from "../../../src/app/fork-profile.js";
import { ForkReplay } from "../../../src/app/fork-replay.js";
import { guardsBefore, undoneBefore } from "../../../src/app/fork-skipped.js";
import { isOpaque, maskedStateOf, surrogatedRecord } from "../../../src/app/fork-surrogates.js";
import type { ForkRehydrated } from "../../../src/app/fork-types.js";
import * as forkCheckpoint from "../../../src/app/fork-checkpoint.js";
import { forkIn, type ForkSources } from "../../../src/app/fork.js";
import { ExecutionStatus } from "../../../src/app/types.js";
import { Tool } from "../../../src/components/index.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { SimulationError } from "../../../src/core/error-families/simulation-errors.js";
import { Text } from "../../../src/dto/index.js";
import { currentShadowScope } from "../../../src/eval/shadow/shadow-scope.js";
import { CostReport } from "../../../src/finops/usage.js";
import { A2ACallOperation, A2ACallStatus } from "../../../src/flow/runtime/a2a-calls.js";
import { ActionCallStatus } from "../../../src/flow/runtime/action-calls.js";
import { ChildExecutionStatus } from "../../../src/flow/runtime/child-records.js";
import type { RuntimeGraph } from "../../../src/flow/runtime/graph-model.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ToolCallStatus } from "../../../src/flow/runtime/tool-calls.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../../src/infrastructure/execution-history-types.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { FORK_RUN_KEY, ForkRun, initialOf } from "../../../src/run/fork-run.js";
import { PiiAction } from "../../../src/pii/actions.js";
import { ToolRefusal } from "../../../src/tools/index.js";
import { hours } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const exitsOf = (next?: string) => ({
  ...(next === undefined ? {} : { next: { to: next } }),
  cases: new Map(),
  routes: new Map(),
  errors: [],
});

const BASE_RECORD: ExecutionHistoryRecord = asFixture<ExecutionHistoryRecord>({
  executionId: "exec-1",
  rootExecutionId: "exec-1",
  threadId: "thread-1",
  tenantId: "tenant-1",
  application: { name: "app", version: "1.0.0", instanceId: "inst-1" },
  workflow: { name: "wf", version: "1.0.0", startedVersion: "1.0.0", configHash: "h" },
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
  actionCalls: [],
  a2aCalls: [],
  retrievals: [],
  steps: [],
});

const BASE_STATE: ForkRehydrated = asFixture<ForkRehydrated>({
  target: { nodeId: "start", visitNumber: 1, index: 0 },
  startInput: null,
  scope: {},
  outdatedValues: [],
  path: [],
  visits: { start: 1 },
  steps: 0,
  lastError: null,
  sidePath: null,
  handledErrors: ["err-1"],
  stepRecords: [],
  skippedUpstreamSteps: [],
  rehydratedSlots: [],
});

describe("fork-effects edge cases", () => {
  class RoIn {
    readonly tag = "in";
  }
  class RoOut {
    readonly tag = "out";
  }
  @Tool({
    name: "ro-tool",
    description: "read only",
    effect: "read-only",
    timeout: hours(1),
    input: RoIn,
    output: RoOut,
  })
  class RoTool {
    execute(_input: RoIn): RoOut {
      return new RoOut();
    }
  }
  @Tool({
    name: "rw-tool",
    description: "writes",
    effect: "at-least-once",
    reason: "test",
    timeout: hours(1),
    input: RoIn,
    output: RoOut,
  })
  class RwTool {
    execute(_input: RoIn): RoOut {
      return new RoOut();
    }
  }
  class Plain {
    readonly tag = "plain";
  }

  it("follows launch branches/join/groups/joinErrors only for the launcher node and skips missing nodes", () => {
    const graph = asFixture<RuntimeGraph>({
      nodes: new Map([
        [
          "launcher",
          {
            id: "launcher",
            declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
            exits: exitsOf(),
          },
        ],
        [
          "branch-a",
          {
            id: "branch-a",
            declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
            exits: exitsOf(),
          },
        ],
        [
          "join-a",
          {
            id: "join-a",
            declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
            exits: exitsOf(),
          },
        ],
        [
          "group-a",
          {
            id: "group-a",
            declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
            exits: exitsOf(),
          },
        ],
        [
          "jerr-a",
          {
            id: "jerr-a",
            declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
            exits: exitsOf(),
          },
        ],
        [
          "other-branch",
          {
            id: "other-branch",
            declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
            exits: exitsOf(),
          },
        ],
      ]),
      launches: [
        {
          launch: { launcher: "launcher", branches: [{ node: "branch-a" }] },
          join: { to: "join-a" },
          groups: [{ edge: { to: "group-a" } }],
          joinErrors: [{ to: "jerr-a" }],
        },
        {
          launch: { launcher: "someone-else", branches: [{ node: "other-branch" }] },
          join: { to: "other-branch" },
          groups: [{ edge: { to: "other-branch" } }],
          joinErrors: [{ to: "other-branch" }],
        },
      ],
    });

    const ids = reachableNodes(graph, ["launcher", "ghost"]).map((n) => n.id);
    expect(ids).toEqual(["launcher", "branch-a", "join-a", "group-a", "jerr-a"]);
  });

  it("handles agents without tools, non-tool entries, unknown child workflows, and recursive workflows", () => {
    class RootWf {
      readonly tag = "root";
    }
    class ChildWf {
      readonly tag = "child";
    }
    const deps = asFixture<{ graph: RuntimeGraph; childDepsOf?: (t: unknown) => unknown }>({
      graph: {
        type: RootWf,
        starts: ["agent-no-tools"],
        launches: [],
        nodes: new Map([
          [
            "agent-no-tools",
            {
              id: "agent-no-tools",
              declaration: { kind: ComponentKind.Agent, options: {} },
              exits: exitsOf("agent-mixed"),
            },
          ],
          [
            "agent-mixed",
            {
              id: "agent-mixed",
              declaration: {
                kind: ComponentKind.Agent,
                options: { tools: [Plain, RoTool, RwTool] },
              },
              exits: exitsOf("unknown-child"),
            },
          ],
          [
            "unknown-child",
            {
              id: "unknown-child",
              component: ChildWf,
              declaration: { kind: ComponentKind.Workflow, options: {} },
              exits: exitsOf("self"),
            },
          ],
          [
            "self",
            {
              id: "self",
              component: RootWf,
              declaration: { kind: ComponentKind.Workflow, options: {} },
              exits: exitsOf(),
            },
          ],
        ]),
      },
      childDepsOf: undefined,
    });

    expect(effectsOfFork(deps as never, "agent-no-tools")).toEqual([
      { id: "agent-mixed.rw-tool", kind: "tool", effect: "at-least-once" },
      { id: "unknown-child", kind: "action", effect: undefined },
    ]);

    const recursiveChildDeps = asFixture<{ graph: RuntimeGraph }>({
      graph: {
        type: ChildWf,
        starts: ["recurse"],
        launches: [],
        nodes: new Map([
          [
            "recurse",
            {
              id: "recurse",
              component: ChildWf,
              declaration: { kind: ComponentKind.Workflow, options: {} },
              exits: exitsOf(),
            },
          ],
        ]),
      },
    });
    const withChild = {
      ...deps,
      childDepsOf: (t: unknown) => (t === ChildWf ? recursiveChildDeps : undefined),
    };
    expect(effectsOfFork(withChild as never, "unknown-child")).toEqual([]);
  });
});

describe("fork-line edge cases", () => {
  const undoableDeps = () => {
    class ChildWf {
      readonly tag = "child";
    }
    return asFixture<BuiltApp["deps"]>({
      graph: {
        type: class Wf {
          readonly tag = "wf";
        },
        branchNodes: new Set(),
        nodes: new Map([
          [
            "act",
            {
              id: "act",
              declaration: {
                kind: ComponentKind.Action,
                options: {
                  compensateWith: class Undo {
                    readonly tag = "undo";
                  },
                },
              },
              exits: exitsOf(),
            },
          ],
          [
            "sub",
            {
              id: "sub",
              kind: ComponentKind.Workflow,
              component: ChildWf,
              declaration: { kind: ComponentKind.Workflow, options: {} },
              exits: exitsOf(),
            },
          ],
        ]),
        launches: [],
      },
      childDepsOf: () =>
        asFixture({
          graph: { type: ChildWf, branchNodes: new Set(), nodes: new Map(), launches: [] },
        }),
      turns: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
    });
  };

  it("includes queued in OPEN_TURNS and rejects unended queued or child turns", async () => {
    expect(OPEN_TURNS.has("queued")).toBe(true);
    const record = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [{ step: { nodeId: "act", visitNumber: 1 } }],
      children: [
        {
          executionId: "child-1",
          status: ChildExecutionStatus.Finished,
          launchedBy: { nodeId: "sub", visitNumber: 1 },
          steps: [],
          children: [],
        },
      ],
    });

    const queuedDeps = {
      ...undoableDeps(),
      turns: {
        findByTenantIdAndRunId: (_t: string, id: string) =>
          Promise.resolve(id === "exec-1" ? { status: "queued" } : undefined),
      },
    };
    await expect(
      assertNotUndone(
        asFixture<ForkLine>({
          history: {},
          outboundCalls: {},
          deps: queuedDeps,
          record,
          index: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.unended-source", executionId: "exec-1" });

    const runningChildDeps = {
      ...undoableDeps(),
      turns: {
        findByTenantIdAndRunId: (_t: string, id: string) =>
          Promise.resolve(id === "child-1" ? { status: "running" } : undefined),
      },
    };
    await expect(
      assertNotUndone(
        asFixture<ForkLine>({
          history: {},
          outboundCalls: {},
          deps: runningChildDeps,
          record,
          index: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.unended-source", executionId: "exec-1" });
  });

  it("rejects missing, compacted, and excessively deep replay lineages with UntrustedSource", async () => {
    const replayed = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [{ step: { nodeId: "act", visitNumber: 1 }, isReplayed: true }],
    });
    const plainOrigin = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      executionId: "orig-1",
      steps: [{ step: { nodeId: "act", visitNumber: 1 } }],
    });

    const missingFind = vi.fn(() => Promise.resolve(replayed));
    await expect(
      assertNotUndone(
        asFixture<ForkLine>({
          history: { findByTenantIdAndExecutionId: missingFind },
          outboundCalls: {},
          deps: undoableDeps(),
          record: replayed,
          index: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.untrusted-source", executionId: "exec-1" });
    expect(missingFind).not.toHaveBeenCalled();

    const compactedDeps = {
      ...undoableDeps(),
      turns: { findByTenantIdAndRunId: () => Promise.resolve({ replayOf: "orig-1" }) },
    };
    await expect(
      assertNotUndone(
        asFixture<ForkLine>({
          history: {
            findByTenantIdAndExecutionId: () =>
              Promise.resolve({ ...plainOrigin, payloadCompacted: true }),
          },
          outboundCalls: {},
          deps: compactedDeps,
          record: replayed,
          index: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.untrusted-source", executionId: "orig-1" });

    await expect(
      assertNotUndone(
        asFixture<ForkLine>({
          history: {
            findByTenantIdAndExecutionId: () =>
              Promise.resolve({ ...plainOrigin, payloadCompacted: false }),
          },
          outboundCalls: {},
          deps: compactedDeps,
          record: replayed,
          index: 1,
        }),
      ),
    ).resolves.toBeUndefined();

    const loopDeps = {
      ...undoableDeps(),
      turns: { findByTenantIdAndRunId: () => Promise.resolve({ replayOf: "exec-1" }) },
    };
    await expect(
      assertNotUndone(
        asFixture<ForkLine>({
          history: { findByTenantIdAndExecutionId: () => Promise.resolve(replayed) },
          outboundCalls: {},
          deps: loopDeps,
          record: replayed,
          index: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.untrusted-source", executionId: "exec-1" });
  });
});

describe("fork-live edge cases", () => {
  it("ignores tenant weight, labels outdated hidden fields, re-checks settled calls, and skips compacted records", async () => {
    const baseParts = (): LiveForkParts =>
      asFixture<LiveForkParts>({
        request: { executionId: "exec-1", fromStep: "start", dryRun: false },
        history: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
        outboundCalls: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
        deps: {
          graph: {
            type: class Wf {
              readonly tag = "wf";
            },
            nodes: new Map(),
            launches: [],
          },
          turns: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
        },
        record: {
          ...BASE_RECORD,
          contexts: { tenant: { tenantId: "tenant-1", weight: 5 }, execution: {} },
        },
        index: 0,
        isRaw: true,
        state: BASE_STATE,
        masked: { maskedFields: [], hasRedactedFields: false },
        contexts: { tenant: { tenantId: "tenant-1", weight: 99 }, execution: {} },
        effects: [],
      });

    await expect(assertLiveForkable(baseParts())).resolves.toBeUndefined();

    await expect(
      assertLiveForkable(
        asFixture<LiveForkParts>({
          ...baseParts(),
          contexts: { tenant: { tenantId: "tenant-other", weight: 5 }, execution: {} },
        }),
      ),
    ).rejects.toMatchObject({
      code: "fork.caller-changed",
      fields: ["tenant.tenantId"],
    });

    await expect(
      assertLiveForkable(
        asFixture<LiveForkParts>({
          ...baseParts(),
          isRaw: false,
          state: {
            ...BASE_STATE,
            outdatedValues: [{ slot: "CardDto", value: { card: "<card>" } }],
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "fork.surrogate-live-refused",
      fields: ["outdated.CardDto.card"],
    });

    await expect(
      assertStillForkable(
        asFixture<LiveForkParts>({
          ...baseParts(),
          outboundCalls: {
            findAllByTenantIdAndRootExecutionId: () =>
              Promise.resolve([
                { status: OutboundCallStatus.Pending, step: { nodeId: "pay", visitNumber: 1 } },
              ]),
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.unsettled-call" });

    await expect(
      assertStillForkable(
        asFixture<LiveForkParts>({
          ...baseParts(),
          index: 1,
          history: {
            findByTenantIdAndExecutionId: () =>
              Promise.resolve({
                ...BASE_RECORD,
                payloadCompacted: true,
                steps: [{ step: { nodeId: "pay", visitNumber: 1 } }],
                compensations: [{ compensated: { nodeId: "pay", visitNumber: 1 } }],
              }),
          },
        }),
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertStillForkable(
        asFixture<LiveForkParts>({
          ...baseParts(),
          index: 1,
          history: {
            findByTenantIdAndExecutionId: () =>
              Promise.resolve({
                ...BASE_RECORD,
                payloadCompacted: false,
                steps: [{ step: { nodeId: "pay", visitNumber: 1 } }],
                compensations: [{ compensated: { nodeId: "pay", visitNumber: 1 } }],
              }),
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "fork.compensated-source" });
  });
});

describe("fork-profile edge cases", () => {
  const workflow = asFixture<BuiltApp>({ deps: { config: { name: "wf" } } });
  const other = asFixture<BuiltApp>({ deps: { config: { name: "other" } } });

  it("returns a Promise-returning close() when no profile is requested", async () => {
    const target = await profileTargetOf(
      asFixture<ForkSources>({ workflows: [workflow] }),
      workflow,
      "exec-1",
      undefined,
    );
    expect(target.close()).toBeInstanceOf(Promise);
    await expect(target.close()).resolves.toBeUndefined();
  });

  it("throws ConfigError.Option when withProfile is missing, and closes/throws SourceNotFound when workflow is absent", async () => {
    await expect(
      profileTargetOf(
        asFixture<ForkSources>({ workflows: [workflow] }),
        workflow,
        "exec-1",
        "strict",
      ),
    ).rejects.toMatchObject({
      message: "overrides.profile is not supported on this instance",
    });
    await expect(
      profileTargetOf(
        asFixture<ForkSources>({ workflows: [workflow] }),
        workflow,
        "exec-1",
        "strict",
      ),
    ).rejects.toBeInstanceOf(ConfigError.Option);

    const close = vi.fn(() => Promise.resolve());
    await expect(
      profileTargetOf(
        asFixture<ForkSources>({
          workflows: [workflow],
          withProfile: () => Promise.resolve({ workflows: [other], close }),
        }),
        workflow,
        "exec-1",
        "strict",
      ),
    ).rejects.toMatchObject({ code: "fork.source-not-found", executionId: "exec-1" });
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("fork-replay edge cases", () => {
  const callAt = (
    nodeId: string,
    visitNumber: number,
    name: string,
    input: unknown,
    answer: object,
  ) => ({
    step: { nodeId, visitNumber, component: { name } },
    input,
    ...answer,
  });

  it("filters calls before target.index, drops opaque inputs and non-frozen failures, and preserves refusal/failure answers", async () => {
    const record = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [{ step: { nodeId: "s", visitNumber: 1 } }, { step: { nodeId: "s", visitNumber: 2 } }],
      toolCalls: [
        callAt(
          "s",
          1,
          "tool-a",
          { q: "before" },
          { status: ToolCallStatus.Succeeded, output: "old" },
        ),
        callAt(
          "s",
          2,
          "tool-a",
          { q: "after" },
          { status: ToolCallStatus.Succeeded, output: "ok" },
        ),
        callAt(
          "s",
          2,
          "tool-refuse",
          { q: "r" },
          { status: ToolCallStatus.Refused, error: { name: "Refusal", message: "nope" } },
        ),
        callAt(
          "s",
          2,
          "tool-fail",
          { q: "f" },
          { status: ToolCallStatus.Failed, error: { name: "E", message: "boom", code: "E_FAIL" } },
        ),
        callAt(
          "s",
          2,
          "tool-opaque",
          { q: "<email>" },
          { status: ToolCallStatus.Succeeded, output: "hidden" },
        ),
        callAt(
          "s",
          2,
          "tool-pii",
          { email: "alice@a.com" },
          { status: ToolCallStatus.Succeeded, output: "alice" },
        ),
      ],
      actionCalls: [
        {
          ...callAt(
            "s",
            1,
            "act-a",
            { x: 1 },
            { status: ActionCallStatus.Succeeded, output: "old" },
          ),
          action: "act-a",
        },
        {
          ...callAt(
            "s",
            2,
            "act-a",
            { x: 1 },
            { status: ActionCallStatus.Succeeded, output: "new" },
          ),
          action: "act-a",
        },
      ],
      a2aCalls: [
        {
          step: { nodeId: "s", visitNumber: 1 },
          agent: "peer",
          operation: A2ACallOperation.Send,
          input: { q: "old" },
          status: A2ACallStatus.Succeeded,
          output: "old-a2a",
        },
        {
          step: { nodeId: "s", visitNumber: 2 },
          agent: "peer",
          operation: A2ACallOperation.Send,
          input: { q: "new" },
          status: A2ACallStatus.Succeeded,
          output: "new-a2a",
        },
      ],
      children: [
        {
          executionId: "c1",
          launchedBy: { nodeId: "s", visitNumber: 1 },
          toolCalls: [
            callAt(
              "cs",
              1,
              "child-tool",
              { q: "before" },
              { status: ToolCallStatus.Succeeded, output: "c-old" },
            ),
          ],
          retrievals: [],
          steps: [],
          children: [],
        },
        {
          executionId: "c2",
          launchedBy: { nodeId: "s", visitNumber: 2 },
          toolCalls: [
            callAt(
              "cs",
              1,
              "child-tool",
              { q: "after" },
              { status: ToolCallStatus.Succeeded, output: "c-new" },
            ),
          ],
          retrievals: [],
          steps: [],
          children: [],
        },
      ],
    });
    const state = { ...BASE_STATE, target: { nodeId: "s", visitNumber: 2, index: 1 } };

    // Legacy 0.1.3 record without a2aCalls constructs ForkReplay without throwing
    const legacyRecord = asFixture<ExecutionHistoryRecord>({
      ...record,
      actionCalls: undefined,
      a2aCalls: undefined,
    });
    const legacyReplay = new ForkReplay(legacyRecord, state, false);
    expect(
      await legacyReplay.answerTo({ boundary: "a2a", name: "peer.send", input: { q: "new" } }),
    ).toBeUndefined();

    const replayLive = new ForkReplay(record, state, false);
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "tool-a", input: { q: "before" } }),
    ).toBeUndefined();
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "tool-a", input: { q: "after" } }),
    ).toEqual({ value: "ok" });
    expect(
      await replayLive.answerTo({ boundary: "a2a", name: "peer.send", input: { q: "old" } }),
    ).toBeUndefined();
    expect(
      await replayLive.answerTo({ boundary: "a2a", name: "peer.send", input: { q: "new" } }),
    ).toEqual({ value: "new-a2a" });
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "child-tool", input: { q: "before" } }),
    ).toBeUndefined();
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "child-tool", input: { q: "after" } }),
    ).toEqual({ value: "c-new" });
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "tool-refuse", input: { q: "r" } }),
    ).toEqual({
      value: ToolRefusal.of({ reason: "nope" }),
    });
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "tool-fail", input: { q: "f" } }),
    ).toBeUndefined();
    expect(
      await replayLive.answerTo({ boundary: "tool", name: "tool-opaque", input: { q: "<email>" } }),
    ).toBeUndefined();
    expect(
      await replayLive.answerTo({
        boundary: "tool",
        name: "tool-pii",
        input: { email: "bob@b.com" },
      }),
    ).toBeUndefined();
    expect(
      await replayLive.answerTo({ boundary: "action", name: "act-a", input: { x: 1 } }),
    ).toEqual({ value: "new" });
    expect(await replayLive.run(() => Promise.resolve(currentShadowScope()))).toBeUndefined();

    const frozen = new ForkReplay(record, state, true);
    await expect(
      frozen.run(() => {
        const scope = currentShadowScope();
        return Promise.resolve({
          hasCassette: scope?.cassette !== undefined,
          hasTripwire: scope?.tripwire !== undefined,
        });
      }),
    ).resolves.toEqual({ hasCassette: true, hasTripwire: true });
    await expect(
      frozen.answerTo({ boundary: "tool", name: "tool-fail", input: { q: "f" } }),
    ).rejects.toThrow("the kept call failed (E_FAIL)");
    await expect(frozen.run(() => Promise.reject(new Error("unrelated")))).rejects.toThrow(
      "unrelated",
    );
    await expect(
      frozen.answerTo({ boundary: "tool", name: "missing", input: {} }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('tool "missing"') as string,
    });
    await expect(
      frozen.run(async () => {
        await frozen
          .answerTo({ boundary: "tool", name: "missing", input: {} })
          .catch(() => undefined);
        throw new Error("swallowed");
      }),
    ).rejects.toBeInstanceOf(SimulationError.Refused);

    const frozenSwallowedResolve = new ForkReplay(record, state, true);
    await expect(
      frozenSwallowedResolve.run(async () => {
        await frozenSwallowedResolve
          .answerTo({ boundary: "tool", name: "missing", input: {} })
          .catch(() => undefined);
        return "ok";
      }),
    ).rejects.toBeInstanceOf(SimulationError.Refused);
  });
});

describe("fork-skipped edge cases", () => {
  it("resolves parallel copy nodeIds, handles missing/self/grandchild workflows, and checks any undone child step", () => {
    class ParentWf {
      readonly tag = "parent";
    }
    class ChildWf {
      readonly tag = "child";
    }
    class GrandWf {
      readonly tag = "grand";
    }
    const deps = asFixture<BuiltApp["deps"]>({
      graph: {
        type: ParentWf,
        branchNodes: new Set(),
        launches: [],
        nodes: new Map([
          [
            "check",
            {
              id: "check",
              kind: ComponentKind.Action,
              declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
              exits: exitsOf(),
            },
          ],
          [
            "undone-step",
            {
              id: "undone-step",
              kind: ComponentKind.Action,
              declaration: { kind: ComponentKind.Action, options: { effect: "at-least-once" } },
              exits: exitsOf(),
            },
          ],
          [
            "self",
            {
              id: "self",
              kind: ComponentKind.Workflow,
              component: ParentWf,
              declaration: { kind: ComponentKind.Workflow, options: {} },
              exits: exitsOf(),
            },
          ],
          [
            "child",
            {
              id: "child",
              kind: ComponentKind.Workflow,
              component: ChildWf,
              declaration: { kind: ComponentKind.Workflow, options: {} },
              exits: exitsOf(),
            },
          ],
        ]),
      },
      childDepsOf: (t: unknown) =>
        t === ChildWf
          ? asFixture({
              graph: {
                type: ChildWf,
                branchNodes: new Set(),
                launches: [],
                nodes: new Map([
                  [
                    "sub",
                    {
                      id: "sub",
                      kind: ComponentKind.Workflow,
                      component: GrandWf,
                      declaration: { kind: ComponentKind.Workflow, options: {} },
                      exits: exitsOf(),
                    },
                  ],
                ]),
              },
              childDepsOf: undefined,
            })
          : undefined,
    });

    const record = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [
        { step: { nodeId: "check#2", visitNumber: 1 }, guardrailDecisions: [] },
        { step: { nodeId: "child", visitNumber: 1 }, guardrailDecisions: [] },
        { step: { nodeId: "self", visitNumber: 1 }, guardrailDecisions: [] },
        { step: { nodeId: "end", visitNumber: 1 }, guardrailDecisions: [] },
      ],
      children: [
        {
          executionId: "c1",
          status: ChildExecutionStatus.Finished,
          launchedBy: { nodeId: "child", visitNumber: 1 },
          steps: [
            { step: { nodeId: "kept", visitNumber: 1 }, guardrailDecisions: [] },
            { step: { nodeId: "undone-step", visitNumber: 1 }, guardrailDecisions: [] },
          ],
          children: [
            {
              executionId: "c2",
              status: ChildExecutionStatus.Finished,
              launchedBy: { nodeId: "sub", visitNumber: 1 },
              steps: [],
              children: [],
            },
          ],
        },
        {
          executionId: "c-self",
          status: ChildExecutionStatus.Finished,
          launchedBy: { nodeId: "self", visitNumber: 1 },
          steps: [{ step: { nodeId: "check", visitNumber: 1 }, guardrailDecisions: [] }],
          children: [],
        },
      ],
      compensations: [{ compensated: { nodeId: "undone-step", visitNumber: 1 } }],
    });

    expect(guardsBefore(record, deps, 3)).toEqual(["check#2:1", "child:1", "self:1"]);
    expect(undoneBefore(record, deps, 3)).toEqual(["child:1"]);

    // Child with no grandchildren distinguishes some() from every() and () => undefined
    const childOnlyRecord = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [
        { step: { nodeId: "child", visitNumber: 1 }, guardrailDecisions: [] },
        { step: { nodeId: "end", visitNumber: 1 }, guardrailDecisions: [] },
      ],
      children: [
        {
          executionId: "c-some",
          status: ChildExecutionStatus.Finished,
          launchedBy: { nodeId: "child", visitNumber: 1 },
          steps: [
            { step: { nodeId: "kept", visitNumber: 1 }, guardrailDecisions: [] },
            { step: { nodeId: "undone-step", visitNumber: 1 }, guardrailDecisions: [] },
          ],
          children: [],
        },
      ],
      compensations: [{ compensated: { nodeId: "undone-step", visitNumber: 1 } }],
    });
    expect(undoneBefore(childOnlyRecord, deps, 2)).toEqual(["child:1"]);

    const childNoneUndone = asFixture<ExecutionHistoryRecord>({
      ...childOnlyRecord,
      compensations: [],
    });
    expect(undoneBefore(childNoneUndone, deps, 2)).toEqual([]);

    // Missing launcher node and non-Workflow launcher node both yield undefined deps cleanly
    const cleanChildDeps = asFixture({
      graph: { type: ChildWf, branchNodes: new Set(), launches: [], nodes: new Map() },
      childDepsOf: undefined,
    });
    const nonWorkflowDeps = asFixture<BuiltApp["deps"]>({
      graph: {
        type: ParentWf,
        branchNodes: new Set(),
        launches: [],
        nodes: new Map([
          [
            "not-wf",
            {
              id: "not-wf",
              kind: ComponentKind.Action,
              component: ChildWf,
              declaration: { kind: ComponentKind.Action, options: { effect: "read-only" } },
              exits: exitsOf(),
            },
          ],
        ]),
      },
      childDepsOf: (t: unknown) => (t === ChildWf ? cleanChildDeps : undefined),
    });
    const nonWfChildRecord = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [
        { step: { nodeId: "not-wf", visitNumber: 1 }, guardrailDecisions: [] },
        { step: { nodeId: "end", visitNumber: 1 }, guardrailDecisions: [] },
      ],
      children: [
        {
          executionId: "c-not-wf",
          status: ChildExecutionStatus.Finished,
          launchedBy: { nodeId: "not-wf", visitNumber: 1 },
          steps: [],
          children: [],
        },
      ],
    });
    expect(guardsBefore(nonWfChildRecord, nonWorkflowDeps, 2)).toEqual(["not-wf:1"]);

    const missingChildRecord = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [
        { step: { nodeId: "missing-node", visitNumber: 1 }, guardrailDecisions: [] },
        { step: { nodeId: "end", visitNumber: 1 }, guardrailDecisions: [] },
      ],
      children: [
        {
          executionId: "c-missing",
          status: ChildExecutionStatus.Finished,
          launchedBy: { nodeId: "missing-node", visitNumber: 1 },
          steps: [],
          children: [],
        },
      ],
    });
    expect(guardsBefore(missingChildRecord, nonWorkflowDeps, 2)).toEqual(["missing-node:1"]);
  });
});

describe("fork-surrogates edge cases", () => {
  class SecretDto {
    @Text({ prompt: "note", sensitive: PiiAction.mask() })
    note!: string;
  }

  it("strips only leading list: prefix and resolves start input DTOs safely", () => {
    const graph = asFixture<Pick<RuntimeGraph, "nodes" | "dtos">>({
      nodes: new Map([
        ["start-dto", { declaration: { options: { input: SecretDto } } }],
        ["start-map", { declaration: { options: { input: { a: 1 } } } }],
        ["start-none", { declaration: { options: {} } }],
        ["start-empty-key", { declaration: { options: { "": SecretDto } } }],
      ]),
      dtos: new Map([
        ["SecretDto", SecretDto],
        ["prefix:SecretDto", SecretDto],
      ]),
    });
    const record = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      start: { name: "start-dto", kind: ComponentKind.WorkflowStart },
      input: { note: "<note>" },
      scope: [{ slot: "list:SecretDto", value: [{ note: "<note>" }] }],
      outdatedValues: [{ slot: "prefix:list:SecretDto", value: { note: "<note>" } }],
    });
    const out = surrogatedRecord(record, graph);
    expect(out.record.input).not.toEqual({ note: "<note>" });
    expect(isOpaque(out.record.input)).toBe(false);
    expect(out.record.scope[0]?.value).not.toEqual([{ note: "<note>" }]);
    expect(isOpaque(out.record.scope[0]?.value)).toBe(false);
    // prefix:list:SecretDto must NOT match /^list:/ to hit prefix:SecretDto
    expect(out.record.outdatedValues[0]?.value).toEqual({ note: "<note>" });

    expect(
      surrogatedRecord(
        asFixture<ExecutionHistoryRecord>({
          ...record,
          start: { name: "start-map", kind: ComponentKind.WorkflowStart },
        }),
        graph,
      ).record.input,
    ).toEqual({ note: "<note>" });
    expect(
      surrogatedRecord(
        asFixture<ExecutionHistoryRecord>({
          ...record,
          start: { name: "start-none", kind: ComponentKind.WorkflowStart },
        }),
        graph,
      ).record.input,
    ).toEqual({ note: "<note>" });
    expect(
      surrogatedRecord(
        asFixture<ExecutionHistoryRecord>({
          ...record,
          start: { name: "start-empty-key", kind: ComponentKind.WorkflowStart },
        }),
        graph,
      ).record.input,
    ).toEqual({ note: "<note>" });
    expect(
      surrogatedRecord(
        asFixture<ExecutionHistoryRecord>({
          ...record,
          start: { name: "missing", kind: ComponentKind.WorkflowStart },
        }),
        graph,
      ).record.input,
    ).toEqual({ note: "<note>" });
  });

  it("detects opaque values in arrays/objects and handles mismatched shapes in maskedStateOf", () => {
    expect(isOpaque(["plain"])).toBe(false);
    expect(isOpaque(["plain", "<email>"])).toBe(true);
    expect(isOpaque({ a: "plain", b: "<email>" })).toBe(true);

    const masked = maskedStateOf(
      {
        startInput: ["a"],
        scope: { k: { value: { x: 1 } }, onlyKept: { value: "v" } } as never,
        outdatedValues: [{ slot: "gone", value: "v" }] as never,
      },
      {
        startInput: "not-array",
        scope: { k: { value: 42 } } as never,
        outdatedValues: [],
      },
    );
    expect(masked.maskedFields).toEqual(["input", "scope.k", "scope.onlyKept", "outdated.gone"]);
    expect(masked.hasRedactedFields).toBe(false);

    const redactedOutdated = maskedStateOf(
      { startInput: "a", scope: {}, outdatedValues: [] },
      { startInput: "a", scope: {}, outdatedValues: [{ slot: "s", value: "<email>" }] as never },
    );
    expect(redactedOutdated.hasRedactedFields).toBe(true);
  });
});

describe("forkIn edge cases", () => {
  it("reports 'app.fork options' on invalid caller options", async () => {
    await expect(
      forkIn(asFixture<ForkSources>({}), {
        executionId: "exec-1",
        fromStep: "start",
        ownerId: "ann",
        anyOwner: true,
      }),
    ).rejects.toThrow("app.fork options");
  });

  it("throws UnknownStep when start node is missing, passes undefined on unmodified workflow, forwards options, and always closes profile", async () => {
    const close = vi.fn(() => Promise.resolve());
    const execute = vi.fn<ForkSources["execute"]>(() =>
      Promise.resolve(
        asFixture<Awaited<ReturnType<ForkSources["execute"]>>>({
          status: ExecutionStatus.Finished,
          output: {},
        }),
      ),
    );
    const wf = asFixture<BuiltApp>({
      deps: {
        config: {
          name: "wf",
          version: "1.0.0",
          defaults: {},
          agents: {},
          modelBindings: {},
          profiles: [],
        },
        contexts: { application: { name: "app", profiles: [] } },
        graph: {
          type: class Wf {
            readonly tag = "wf";
          },
          branchNodes: new Set(),
          starts: ["start"],
          flow: [],
          launches: [],
          nodes: new Map([
            [
              "start",
              {
                id: "start",
                kind: ComponentKind.WorkflowStart,
                component: class Start {
                  readonly tag = "start";
                },
                declaration: { kind: ComponentKind.WorkflowStart, options: {} },
                exits: exitsOf(),
                fields: [],
              },
            ],
          ]),
        },
        prompts: {},
        routers: [],
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
          threadOwner: () => Promise.resolve({ owner: "ann" }),
        },
      },
      bundle: { toolClasses: [] },
    });
    const makeSources = (kept: ExecutionHistoryRecord): ForkSources =>
      asFixture<ForkSources>({
        history: {
          findByTenantIdAndExecutionId: () => Promise.resolve(kept),
          findAllByTenantIdAndThreadId: () => Promise.resolve([]),
        },
        workflows: [wf],
        marks: { treesOfScope: () => Promise.resolve({ items: [] }) },
        outboundCalls: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
        auditLog: { record: () => Promise.resolve() },
        newThreadId: () => "thread-new",
        withProfile: () => Promise.resolve({ workflows: [wf], close }),
        execute,
      });

    const withStart = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [
        {
          step: { nodeId: "start", visitNumber: 1, component: { name: "start" } },
          state: { scope: [] },
        },
      ],
    });
    await expect(
      forkIn(
        makeSources(
          asFixture<ExecutionHistoryRecord>({
            ...withStart,
            start: { name: "missing-start", kind: ComponentKind.WorkflowStart },
          }),
        ),
        {
          tenantId: "tenant-1",
          executionId: "exec-1",
          fromStep: "start",
          ownerId: "ann",
          overrides: { profile: "strict" },
        },
      ),
    ).rejects.toMatchObject({ code: "fork.unknown-step", nodeId: "missing-start", targets: [] });
    expect(close).toHaveBeenCalledTimes(1);

    const signal = new AbortController().signal;
    const onStream = () => undefined;
    await forkIn(makeSources(withStart), {
      tenantId: "tenant-1",
      executionId: "exec-1",
      fromStep: "start",
      ownerId: "ann",
      signal,
      onStream,
    });
    expect(execute).toHaveBeenCalledOnce();
    const firstCall = execute.mock.calls[0];
    expect(firstCall).toBeDefined();
    if (firstCall === undefined) return;
    const [, , options, on] = firstCall;
    expect(on).toBeUndefined();
    expect(options.signal).toBe(signal);
    expect(options.onStream).toBe(onStream);
    expect(options.ownerId).toBe("ann");
    expect("includeRecord" in options).toBe(false);
    const firstRun = options.configurable?.[FORK_RUN_KEY];
    expect(firstRun).toBeInstanceOf(ForkRun);
    if (firstRun instanceof ForkRun) expect(firstRun.initialState().fileTranscripts).toEqual({});

    // Raw record keeps its own fileTranscripts
    execute.mockClear();
    await forkIn(
      makeSources(
        asFixture<ExecutionHistoryRecord>({ ...withStart, fileTranscripts: { f1: "spoken" } }),
      ),
      {
        tenantId: "tenant-1",
        executionId: "exec-1",
        fromStep: "start",
        ownerId: "ann",
      },
    );
    const rawOpts = execute.mock.calls[0]?.[2];
    const rawRun = rawOpts?.configurable?.[FORK_RUN_KEY];
    expect(rawRun).toBeInstanceOf(ForkRun);
    if (rawRun instanceof ForkRun)
      expect(rawRun.initialState().fileTranscripts).toEqual({ f1: "spoken" });

    // Also verify ownerId is omitted when the source thread has no owner (dry run on unowned exported record)
    const noOwnerWf = asFixture<BuiltApp>({
      ...wf,
      deps: {
        ...wf.deps,
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
          threadOwner: () => Promise.resolve(undefined),
        },
      },
    });
    const noOwnerSources = asFixture<ForkSources>({
      ...makeSources(withStart),
      history: {
        findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
        findAllByTenantIdAndThreadId: () => Promise.resolve([]),
      },
      workflows: [noOwnerWf],
    });
    execute.mockClear();
    await forkIn(noOwnerSources, {
      tenantId: "tenant-1",
      executionId: "exec-1",
      fromStep: "start",
      records: [withStart],
    });
    const secondCall = execute.mock.calls[0];
    expect(secondCall).toBeDefined();
    if (secondCall === undefined) return;
    const [, , noOwnerOpts] = secondCall;
    expect("ownerId" in noOwnerOpts).toBe(false);
    expect("signal" in noOwnerOpts).toBe(false);
    expect("onStream" in noOwnerOpts).toBe(false);
  });

  it("preserves raw record fileTranscripts and defaults missing fileTranscripts to {} when isRaw is true", async () => {
    const execute = vi.fn<ForkSources["execute"]>(() =>
      Promise.resolve(
        asFixture<Awaited<ReturnType<ForkSources["execute"]>>>({
          status: ExecutionStatus.Finished,
          output: {},
        }),
      ),
    );
    const wf = asFixture<BuiltApp>({
      deps: {
        config: {
          name: "wf",
          version: "1.0.0",
          defaults: {},
          agents: {},
          modelBindings: {},
          profiles: [],
        },
        contexts: { application: { name: "app", profiles: [] } },
        graph: {
          type: class Wf {
            readonly tag = "wf";
          },
          branchNodes: new Set(),
          starts: ["start"],
          flow: [],
          launches: [],
          nodes: new Map([
            [
              "start",
              {
                id: "start",
                kind: ComponentKind.WorkflowStart,
                component: class Start {
                  readonly tag = "start";
                },
                declaration: { kind: ComponentKind.WorkflowStart, options: {} },
                exits: exitsOf(),
                fields: [],
              },
            ],
          ]),
        },
        prompts: {},
        routers: [],
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              status: "paused",
              workflow: "wf",
              threadId: "thread-1",
              configVersion: "1.0.0",
              replayOf: null,
            }),
          threadOwner: () => Promise.resolve({ owner: "ann" }),
          lastTurns: () => Promise.resolve([]),
        },
      },
      bundle: { toolClasses: [] },
    });
    const sources = asFixture<ForkSources>({
      history: {
        findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
        findAllByTenantIdAndThreadId: () => Promise.resolve([]),
      },
      workflows: [wf],
      marks: { treesOfScope: () => Promise.resolve({ items: [] }) },
      outboundCalls: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
      auditLog: { record: () => Promise.resolve() },
      newThreadId: () => "thread-new",
      withProfile: () => Promise.resolve({ workflows: [wf], close: () => Promise.resolve() }),
      execute,
    });
    const withStart: ExecutionHistoryRecord = asFixture<ExecutionHistoryRecord>({
      ...BASE_RECORD,
      steps: [
        {
          step: { nodeId: "start", visitNumber: 1, component: { name: "start" } },
          state: { scope: [] },
        },
      ],
    });
    const liveSpy = vi.spyOn(forkCheckpoint, "liveRecordOf");
    try {
      liveSpy.mockResolvedValueOnce(
        asFixture<ExecutionHistoryRecord>({ ...withStart, fileTranscripts: { f1: "spoken" } }),
      );
      await forkIn(sources, {
        tenantId: "tenant-1",
        executionId: "exec-1",
        fromStep: "start",
        ownerId: "ann",
        surrogatePii: false,
      });
      const rawRunWith = execute.mock.calls[0]?.[2]?.configurable?.[FORK_RUN_KEY];
      expect(rawRunWith).toBeInstanceOf(ForkRun);
      if (rawRunWith instanceof ForkRun)
        expect(rawRunWith.initialState().fileTranscripts).toEqual({ f1: "spoken" });

      execute.mockClear();
      liveSpy.mockResolvedValueOnce(withStart);
      await forkIn(sources, {
        tenantId: "tenant-1",
        executionId: "exec-1",
        fromStep: "start",
        ownerId: "ann",
        surrogatePii: false,
      });
      const rawRunEmpty = execute.mock.calls[0]?.[2]?.configurable?.[FORK_RUN_KEY];
      expect(rawRunEmpty).toBeInstanceOf(ForkRun);
      if (rawRunEmpty instanceof ForkRun)
        expect(rawRunEmpty.initialState().fileTranscripts).toEqual({});
    } finally {
      liveSpy.mockRestore();
    }
  });
});

describe("ForkRun and initialOf edge cases", () => {
  it("exposes FORK_RUN_KEY, safe confirm(), startContext(), initialState(), and clock/piiKey defaults", async () => {
    expect(FORK_RUN_KEY).toBe("agboss.fork-run");
    const run = new ForkRun("src-1", BASE_STATE);
    await expect(run.confirm("e1")).resolves.toBeUndefined();
    expect(run.startContext()).toEqual({ reason: "fork of src-1" });
    expect("actor" in run.startContext()).toBe(false);
    expect(run.initialState().visits).toEqual({ start: 1 });
    expect(run.initialState().handledErrors).toEqual(["err-1"]);
    expect("fileTranscripts" in run.initialState()).toBe(false);

    const withFiles = new ForkRun("src-1", BASE_STATE, { fileTranscripts: { k: "v" } });
    expect(withFiles.initialState().fileTranscripts).toEqual({ k: "v" });

    const initNoPii = initialOf(
      asFixture<Parameters<typeof initialOf>[0]>({}),
      { a: 1 },
      undefined,
    );
    expect(initNoPii.piiKey).toBeNull();
    expect(typeof initNoPii.startedAt).toBe("string");

    const initSharedKey = initialOf(
      asFixture<Parameters<typeof initialOf>[0]>({ pii: { isInstanceKey: false } }),
      { a: 1 },
      undefined,
    );
    expect(initSharedKey.piiKey).toBeNull();

    const initInstanceKey = initialOf(
      asFixture<Parameters<typeof initialOf>[0]>({ pii: { isInstanceKey: true } }),
      { a: 1 },
      undefined,
    );
    expect(typeof initInstanceKey.piiKey).toBe("string");
  });
});
