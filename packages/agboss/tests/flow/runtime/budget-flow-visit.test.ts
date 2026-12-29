import { StepError } from "../../../src/core/error-families/step-errors.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { usd } from "../../../src/units/index.js";
/**
 * #1366 (budget-flow shard) — what a node's visit does with the budgets, each rule on its own over fakes: the
 * visit's limits are checked in its tree's slot before the node runs (and decide whether it counts as a step),
 * what the step's code paid services is added to the node's own usage, a failure carries the spend and its owed
 * undo's, and a limit thrown before the node ran holds the visit back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { compensationsOfHeldVisit, compensationsOfVisit } from "../../../src/flow/compensation.js";
import { checkVisit } from "../../../src/flow/runtime/limits.js";
import { caught } from "../../../src/flow/runtime/visit-failure.js";
import { inTreeSlot, stepFrameOf } from "../../../src/flow/runtime/step-frame.js";
import { passWaitOf } from "../../../src/run/pass-wait.js";
import { visitNode } from "../../../src/flow/runtime/visit.js";
import { visitNumberOf } from "../../../src/flow/runtime/step-frame.js";
import { recordOfNode } from "../../../src/flow/runtime/workflow-keys.js";
import { recordsOf } from "../../../src/flow/runtime/node-runner.js";
import { sidePathAfter } from "../../../src/flow/runtime/limits.js";

vi.mock("../../../src/flow/runtime/limits.js", () => ({
  checkVisit: vi.fn(),
  countsAsStep: vi.fn(() => true),
  isBudgeted: vi.fn(() => true),
  sidePathAfter: vi.fn(() => ({})),
}));
vi.mock("../../../src/flow/runtime/step-frame.js", () => ({
  inTreeSlot: vi.fn((_slot: unknown, work: () => unknown) => work()),
  startedVersionOf: vi.fn(() => "v1"),
  stepFrameOf: vi.fn(() => ({
    execution: { executionId: "e1" },
    step: { component: "component" },
  })),
  visitNumberOf: vi.fn(() => 1),
}));
vi.mock("../../../src/flow/runtime/node-runner.js", () => ({
  reportingOf: vi.fn(),
  recordsOf: vi.fn(() => ({})),
}));
vi.mock("../../../src/flow/runtime/visit-failure.js", () => ({
  caught: vi.fn(),
  risenFromStep: vi.fn((_frame: unknown, _error: unknown, raised: unknown) => raised),
  visited: vi.fn(() => ({ path: ["n"] })),
}));
vi.mock("../../../src/flow/compensation.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/compensation.js")>()),
  compensationsOfVisit: vi.fn(() => Promise.resolve({})),
  compensationsOfHeldVisit: vi.fn(() => Promise.resolve({})),
}));
vi.mock("../../../src/flow/runtime/compensation/step-error-undo.js", () => ({
  hasHeldEntries: vi.fn(() => false),
  undoneHeldEntries: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/visit-write.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/runtime/visit-write.js")>()),
  visitWrite: vi.fn(() => ({ update: {}, outdated: [], cascades: [] })),
}));
vi.mock("../../../src/flow/runtime/visit-step.js", () => ({
  succeededStepsOf: vi.fn(() => ["steps"]),
}));
vi.mock("../../../src/flow/runtime/outdating-report.js", () => ({ reportOutdating: vi.fn() }));
vi.mock("../../../src/flow/runtime/launch/launch-exit.js", () => ({
  launchEdgeOf: vi.fn(),
  launchFor: vi.fn(() => undefined),
  launchTicketOf: vi.fn(),
  nextOfLaunch: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/launch/launch-report.js", () => ({ reportTruncation: vi.fn() }));
vi.mock("../../../src/flow/runtime/scope.js", () => ({
  readInput: vi.fn(() => ({ fields: {} })),
  assertInputPresent: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/lost-pass-records.js", () => ({ recordLostPasses: vi.fn() }));
vi.mock("../../../src/flow/context/frame.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/context/frame.js")>()),
  currentFrame: vi.fn(),
  runInFrame: vi.fn((_frame: unknown, work: () => unknown) => work()),
}));
vi.mock("../../../src/core/run-context.js", () => ({
  extractRunContext: vi.fn(() => ({ clock: { now: () => new Date("2026-11-21T12:00:00.000Z") } })),
}));
vi.mock("../../../src/flow/runtime/workflow-keys.js", () => ({ recordOfNode: vi.fn() }));

vi.mock("../../../src/flow/runtime/launch/launch-attempt.js", async (original) => {
  const real =
    await original<typeof import("../../../src/flow/runtime/launch/launch-attempt.js")>();
  return { ...real, launchAttemptOf: vi.fn(real.launchAttemptOf) };
});
vi.mock("../../../src/flow/runtime/visit-handled.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/runtime/visit-handled.js")>()),
  stoppedAtDispatch: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/held-entries.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/runtime/compensation/held-entries.js")>()),
  withTaken: vi.fn((_site: unknown, own: unknown) => own),
}));
vi.mock("../../../src/flow/observers/execution-event.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/observers/execution-event.js")>()),
  nodeEventOf: vi.fn(() => ({ event: true })),
}));

import { reportingOf } from "../../../src/flow/runtime/node-runner.js";
import { launchAttemptOf } from "../../../src/flow/runtime/launch/launch-attempt.js";
import { stoppedAtDispatch } from "../../../src/flow/runtime/visit-handled.js";
import { withTaken } from "../../../src/flow/runtime/compensation/held-entries.js";
import { extractRunContext } from "../../../src/core/run-context.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import { reportOutdating } from "../../../src/flow/runtime/outdating-report.js";
import { visitWrite } from "../../../src/flow/runtime/visit-write.js";
import {
  launchEdgeOf,
  launchFor,
  launchTicketOf,
  nextOfLaunch,
} from "../../../src/flow/runtime/launch/launch-exit.js";
import { reportTruncation } from "../../../src/flow/runtime/launch/launch-report.js";
import { assertInputPresent } from "../../../src/flow/runtime/scope.js";
import { HeldStepError } from "../../../src/flow/runtime/hold-errors.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import type { RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import type { NodeRunner } from "../../../src/flow/runtime/node-runner.js";
import type { VisitDeps } from "../../../src/flow/runtime/visit.js";
import { asFixture } from "../../helpers/as-fixture.js";

/** A list an update gives: a plain one or an overwrite of one. */
const listOf = <T>(value: readonly T[] | object | undefined): T[] =>
  Array.isArray(value) ? (value as T[]) : [];

const record = (costUsd: number, caller = "x"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const node = {
  id: "n",
  fields: [],
  exits: { next: { to: "after" }, routes: new Map(), cases: new Map(), errors: [] },
};
/** A node that reads a required field the state has no value for (#1458): the ask, or the hold, comes first. */
const needy = {
  ...node,
  fields: [{ name: "limit", slot: "AmountDto", isRequired: true }],
};
const stateOf = () =>
  ({ runId: "run-1", path: ["a"], scope: {}, outdatedValues: [], compensations: [] }) as never;

function setup(reportedUsage: UsageRecord[] = []) {
  const reported = {
    usage: reportedUsage,
    children: [],
    actionCalls: [],
    a2aCalls: [],
    piiTokens: {},
    compensations: [],
  };
  vi.mocked(reportingOf).mockReturnValue({ reported, services: {} });
  vi.mocked(checkVisit).mockResolvedValue(true);
  const deps = {
    limits: { budgets: { record: vi.fn(() => Promise.resolve()) } },
    workflow: { name: "workflow" },
    provenance: {},
    graph: {},
    container: {},
    observer: undefined,
  };
  return { reported, deps };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("#1366: the limits of a visit", () => {
  it("are checked in the tree's slot, before the node runs, against the state and the step's component", async () => {
    const { deps } = setup();
    const order: string[] = [];
    vi.mocked(inTreeSlot).mockImplementation(((_slot: unknown, work: () => unknown) => {
      order.push("slot");
      return work();
    }) as never);
    vi.mocked(checkVisit).mockImplementation(() => {
      order.push("limits");
      return Promise.resolve(true);
    });
    const runner = vi.fn(() => {
      order.push("node");
      return Promise.resolve({ read: [] });
    });
    const state = stateOf();

    await visitNode(node as never, runner as never, deps as never)(state, undefined);

    expect(order).toEqual(["slot", "limits", "node"]);
    expect(checkVisit).toHaveBeenCalledWith(state, node, deps.limits, deps.workflow, "component");
  });

  it("a limit refuses the node: it never runs, and the failure is handled with the spend so far", async () => {
    const { deps } = setup();
    const limit = new LimitError.Agent({
      key: "k",
      limit: 1,
      actual: 2,
      path: [],
      spentUsd: usd(0),
      usage: [],
    });
    vi.mocked(checkVisit).mockRejectedValue(limit);
    vi.mocked(caught).mockReturnValue({ usage: [record(0.5, "handled")] });
    const runner = vi.fn();

    const out = await visitNode(
      node as never,
      runner as never,
      deps as never,
    )(stateOf(), undefined);

    expect(runner).not.toHaveBeenCalled();
    expect(vi.mocked(caught).mock.calls[0]?.[3]).toMatchObject({ ranAsStep: false });
    expect(out.usage).toEqual([record(0.5, "handled")]);
  });

  it("whether the node counted as a step is what the limits said, handed to the failure's handler", async () => {
    const { deps } = setup();
    vi.mocked(checkVisit).mockResolvedValue(true);
    vi.mocked(caught).mockReturnValue({ usage: [] });
    const runner = vi.fn(() => Promise.reject(new Error("broke")));

    await visitNode(node as never, runner as never, deps as never)(stateOf(), undefined);

    expect(vi.mocked(caught).mock.calls[0]?.[3]).toMatchObject({ ranAsStep: true });
  });
});

describe("#1458: a node whose required input has no value", () => {
  const held = new HeldStepError(HoldReason.RequiredInputMissing, "held");
  const visitOf = (runner: ReturnType<typeof vi.fn>, deps: ReturnType<typeof setup>["deps"]) =>
    visitNode(
      asFixture<RuntimeNode>(needy),
      asFixture<NodeRunner>(runner),
      asFixture<VisitDeps>(deps),
    );

  it("is asserted after the limits passed and before the node runs, against the graph, the node and the state", async () => {
    const { deps } = setup();
    const order: string[] = [];
    vi.mocked(checkVisit).mockImplementation(() => {
      order.push("limits");
      return Promise.resolve(true);
    });
    vi.mocked(assertInputPresent).mockImplementation(() => {
      order.push("input");
    });
    const runner = vi.fn(() => {
      order.push("node");
      return Promise.resolve({ read: [] });
    });
    const state = stateOf();

    await visitOf(runner, deps)(state, undefined);

    expect(order).toEqual(["limits", "input", "node"]);
    expect(assertInputPresent).toHaveBeenCalledExactlyOnceWith(deps.graph, needy, state);
  });

  it.each([
    {
      name: "the input check",
      runner: () => Promise.resolve({ read: [] }),
      isInputHeld: true,
      isRunnerCalled: false,
    },
    {
      name: "the node's own code",
      runner: () => Promise.reject(held),
      isInputHeld: false,
      isRunnerCalled: true,
    },
  ])(
    "a step the runtime did not run, held by $name, rises as it is: no failure is handled, no spend is made of it",
    async ({ runner: run, isInputHeld, isRunnerCalled }) => {
      const runner = vi.fn(run);
      const { deps } = setup();
      vi.mocked(checkVisit).mockResolvedValue(true);
      vi.mocked(caught).mockReturnValue({ usage: [] });
      if (isInputHeld)
        vi.mocked(assertInputPresent).mockImplementation(() => {
          throw held;
        });

      const failure = await visitOf(runner, deps)(stateOf(), undefined).catch((e: unknown) => e);

      expect(failure).toBe(held);
      expect(caught).not.toHaveBeenCalled();
      expect(runner.mock.calls.length > 0).toBe(isRunnerCalled);
    },
  );
});

describe("#1366: the spend of a visit", () => {
  it("is the node's usage, then what its code paid services", async () => {
    const { deps } = setup([record(0.125, "service")]);
    const runner = vi.fn(() => Promise.resolve({ read: [], usage: [record(0.5, "node")] }));

    const out = await visitNode(
      node as never,
      runner as never,
      deps as never,
    )(stateOf(), undefined);

    const { succeededStepsOf } = await import("../../../src/flow/runtime/visit-step.js");
    const seen = vi.mocked(succeededStepsOf).mock.calls[0]?.[1];
    expect(seen?.usage?.map((u) => u.caller)).toEqual(["node", "service"]);
    expect(out).toMatchObject({ stepRecords: ["steps"], next: "after", startedVersion: "v1" });
  });

  it("a node that gave no usage spends what its services paid", async () => {
    const { deps } = setup([record(0.125, "service")]);
    const runner = vi.fn(() => Promise.resolve({ read: [] }));

    await visitNode(node as never, runner as never, deps as never)(stateOf(), undefined);

    const { succeededStepsOf } = await import("../../../src/flow/runtime/visit-step.js");
    expect(vi.mocked(succeededStepsOf).mock.calls[0]?.[1].usage).toEqual([
      record(0.125, "service"),
    ]);
  });

  it("the node's own spend is registered for the services before it runs: the same list", async () => {
    const { deps, reported } = setup();
    const runner = vi.fn(() => {
      reported.usage.push(record(0.25, "late"));
      return Promise.resolve({ read: [] });
    });

    const out = await visitNode(
      node as never,
      runner as never,
      deps as never,
    )(stateOf(), undefined);

    expect(out.children).toEqual([]);
    expect(reportingOf).toHaveBeenCalledWith(deps.limits, node, ["a"], undefined, true);
  });
});

describe("#1366: a failed visit's spend and its owed undo's", () => {
  const failing = (error: Error) => vi.fn(() => Promise.reject(error));

  it("the undo's spend follows the visit's own; the entries of a failed child come before the visit's own", async () => {
    const { deps, reported } = setup();
    reported.compensations.push("child-entry" as never);
    vi.mocked(caught).mockReturnValue({ usage: [record(0.5, "visit")] });
    vi.mocked(compensationsOfVisit).mockResolvedValue({
      compensations: ["own-entry"],
      usage: [record(0.25, "undo")],
    } as never);

    const out = await visitNode(
      node as never,
      failing(new Error("x")) as never,
      deps as never,
    )(stateOf(), undefined);

    expect(listOf(out.usage).map((u) => u.caller)).toEqual(["visit", "undo"]);
    expect(out.compensations).toEqual(["child-entry", "own-entry"]);
    expect(out.startedVersion).toBe("v1");
  });

  it("no entries add no key; a handled update with no usage still carries the undo's", async () => {
    const { deps } = setup();
    vi.mocked(caught).mockReturnValue({});
    vi.mocked(compensationsOfVisit).mockResolvedValue({ usage: [record(0.25, "undo")] } as never);

    const out = await visitNode(
      node as never,
      failing(new Error("x")) as never,
      deps as never,
    )(stateOf(), undefined);

    expect(Object.keys(out)).not.toContain("compensations");
    expect(out.usage).toEqual([record(0.25, "undo")]);
  });

  it("a visit held back by a limit runs its owed undo, not the plain one", async () => {
    const { deps } = setup();
    vi.mocked(checkVisit).mockRejectedValue(
      new LimitError.Agent({
        key: "k",
        limit: 1,
        actual: 2,
        path: [],
        spentUsd: usd(0),
        usage: [],
      }),
    );
    vi.mocked(caught).mockReturnValue({});
    vi.mocked(compensationsOfHeldVisit).mockResolvedValue({
      usage: [record(0.25, "held")],
    });

    const out = await visitNode(
      node as never,
      vi.fn() as never,
      deps as never,
    )(stateOf(), undefined);

    expect(compensationsOfHeldVisit).toHaveBeenCalledOnce();
    expect(compensationsOfVisit).not.toHaveBeenCalled();
    expect(out.usage).toEqual([record(0.25, "held")]);
  });

  it("a limit thrown by the node itself, after the limits passed, is no held-back visit", async () => {
    const { deps } = setup();
    vi.mocked(caught).mockReturnValue({});
    vi.mocked(compensationsOfVisit).mockResolvedValue({});
    const limit = new LimitError.Agent({
      key: "k",
      limit: 1,
      actual: 2,
      path: [],
      spentUsd: usd(0),
      usage: [],
    });

    await visitNode(node as never, failing(limit) as never, deps as never)(stateOf(), undefined);

    expect(compensationsOfVisit).toHaveBeenCalledOnce();
    expect(compensationsOfHeldVisit).not.toHaveBeenCalled();
  });

  it("another failure before the limits passed is no held-back visit either", async () => {
    const { deps } = setup();
    vi.mocked(checkVisit).mockRejectedValue(new Error("not a limit"));
    vi.mocked(caught).mockReturnValue({});
    vi.mocked(compensationsOfVisit).mockResolvedValue({});

    await visitNode(node as never, vi.fn() as never, deps as never)(stateOf(), undefined);

    expect(compensationsOfVisit).toHaveBeenCalledOnce();
  });
});

describe("#1366: what a visit reports", () => {
  it("the children its code ran are the visit's, the undo's entries too", async () => {
    const { deps, reported } = setup();
    reported.children.push({ child: 1 } as never);
    vi.mocked(compensationsOfVisit).mockResolvedValue({ compensations: ["e"] } as never);

    const out = await visitNode(
      node as never,
      vi.fn(() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);

    expect(out.children).toEqual([{ child: 1 }]);
    expect(out.compensations).toEqual(["e"]);
  });

  it("the outdated values so far are the state's and this write's, told with the cascades", async () => {
    const { deps } = setup();
    vi.mocked(visitWrite).mockReturnValue({
      update: {},
      outdated: ["w"],
      cascades: ["c"],
    } as never);
    const state = { ...(stateOf() as object), outdatedValues: ["s"] } as never;

    await visitNode(
      node as never,
      vi.fn(() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(state, undefined);

    expect(reportOutdating).toHaveBeenCalledWith(
      ["c"],
      expect.objectContaining({ outdatedSoFar: ["s", "w"] }),
    );
  });

  it("the owed undo is run with the instance's compensation parts, a done visit's too", async () => {
    const { deps } = setup();
    const parts = { registry: true };
    const withParts = { ...deps, compensation: parts };

    await visitNode(
      node as never,
      vi.fn(() => Promise.resolve({ read: [] })) as never,
      withParts as never,
    )(stateOf(), undefined);

    expect(vi.mocked(compensationsOfVisit).mock.calls[0]?.[0]).toMatchObject({ parts });
  });

  it("a visit that launched tells the truncation of its items, from the launch's own maximum", async () => {
    const { deps } = setup();
    const launch = { launch: { maxItems: 7 } };
    const ticket = { launchId: "L1" };
    vi.mocked(launchFor).mockReturnValue(launch as never);
    vi.mocked(launchEdgeOf).mockReturnValue({ to: "x" } as never);
    vi.mocked(launchTicketOf).mockReturnValue(ticket as never);
    vi.mocked(nextOfLaunch).mockReturnValue("<launch>");

    const out = await visitNode(
      node as never,
      vi.fn(() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);

    expect(reportTruncation).toHaveBeenCalledWith(
      expect.objectContaining({ observer: undefined }),
      ticket,
      7,
    );
    expect(out).toMatchObject({ next: "<launch>", launch: ticket });
  });

  it("a visit that launched nothing tells nothing of truncation", async () => {
    const { deps } = setup();

    await visitNode(
      node as never,
      vi.fn(() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);

    expect(reportTruncation).not.toHaveBeenCalled();
  });
});

describe("#1611: the span a visit runs in", () => {
  const trace = {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
    traceFlags: 1,
  };
  const frameWith = (extra: { trace?: object; tracing?: object }) =>
    ({
      execution: {
        executionId: "e1",
        ...(extra.tracing === undefined ? {} : { tracing: extra.tracing }),
      },
      step: { component: "component" },
      ...(extra.trace === undefined ? {} : { trace: extra.trace }),
    }) as never;
  const runnerOf = () => vi.fn(() => Promise.resolve({ read: [] }));

  it("the update keeps the step's span as the traceparent the lost pass got to, and none without a trace", async () => {
    const { deps } = setup();
    vi.mocked(stepFrameOf).mockReturnValue(frameWith({ trace }));
    const traced = await visitNode(
      node as never,
      runnerOf() as never,
      deps as never,
    )(stateOf(), undefined);
    vi.mocked(stepFrameOf).mockReturnValue(frameWith({}));
    const bare = await visitNode(
      node as never,
      runnerOf() as never,
      deps as never,
    )(stateOf(), undefined);

    expect(traced.lastPassTraceparent).toBe(`00-${trace.traceId}-${trace.spanId}-01`);
    expect("lastPassTraceparent" in bare).toBe(false);
  });

  it("the step runs with its span bound as the active one only when it has both a span and the emitter", async () => {
    const { deps } = setup();
    const bind = vi.fn((_trace: unknown, work: () => unknown) => work());
    const bound = async (frame: unknown): Promise<number> => {
      bind.mockClear();
      vi.mocked(stepFrameOf).mockReturnValue(frame as never);
      const runner = runnerOf();
      await visitNode(node as never, runner as never, deps as never)(stateOf(), undefined);
      expect(runner).toHaveBeenCalledOnce();
      return bind.mock.calls.length;
    };

    expect(await bound(frameWith({ trace, tracing: { bind } }))).toBe(1);
    expect(bind).toHaveBeenCalledWith(trace, expect.any(Function));
    expect(await bound(frameWith({ tracing: { bind } }))).toBe(0);
    expect(await bound(frameWith({ trace }))).toBe(0);
    expect(await bound(frameWith({}))).toBe(0);
  });
});

describe("#1366: the spend of a router whose decision names no route of its own", () => {
  it("is the decision error's spend: the router's call and what its code paid services, handled as the failure's", async () => {
    const { deps } = setup([record(0.125, "service")]);
    vi.mocked(caught).mockReturnValue({ usage: [] });
    const runner = vi.fn(() =>
      Promise.resolve({ read: [], route: "nowhere", usage: [record(0.5, "router")] }),
    );

    await visitNode(node as never, runner as never, deps as never)(stateOf(), undefined);

    const failure = vi.mocked(caught).mock.calls[0]?.[2];
    expect(failure).toBeInstanceOf(StepError.RouterDecision);
    expect((failure as StepError.RouterDecision).usage).toEqual([
      record(0.5, "router"),
      record(0.125, "service"),
    ]);
    expect((failure as StepError.RouterDecision).message).toContain(
      '"nowhere" is not one of its routes',
    );
  });

  it("a route the node has is taken: no failure, and the spend goes on with the visit", async () => {
    const { deps } = setup();
    const routed = {
      ...node,
      exits: { ...node.exits, routes: new Map([["yes", { to: "yes-node" }]]) },
    };
    const runner = vi.fn(() =>
      Promise.resolve({ read: [], route: "yes", usage: [record(0.5, "router")] }),
    );

    const out = await visitNode(
      routed as never,
      runner as never,
      deps as never,
    )(stateOf(), undefined);

    expect(caught).not.toHaveBeenCalled();
    expect(out).toMatchObject({ next: "yes-node" });
  });
});

describe("#1366: the way out of a visit, and what the visit writes", () => {
  const casesNode = (cases: [string, object][]) => ({
    ...node,
    exits: { ...node.exits, cases: new Map(cases) },
  });
  const run = async (n: object, outcome: object, deps: object) => {
    const caughtError: unknown[] = [];
    vi.mocked(caught).mockImplementation((_d: unknown, _v: unknown, error: unknown) => {
      caughtError.push(error);
      return {};
    });
    const out = await visitNode(
      n as never,
      vi.fn(() => Promise.resolve(outcome)) as never,
      deps as never,
    )(stateOf(), undefined);
    return { out, error: caughtError[0] };
  };

  it("an answer no route of the router names fails the visit as the step's decision: its node, its visit and its record", async () => {
    const { deps } = setup();
    vi.mocked(visitNumberOf).mockReturnValue(3);
    vi.mocked(recordOfNode).mockReturnValue({ name: "n", kind: "router" } as never);

    const { error } = await run(node, { read: [], route: "nowhere" }, deps);

    expect(error).toBeInstanceOf(StepError.RouterDecision);
    expect(error).toMatchObject({ nodeId: "n", visitNumber: 3 });
    expect((error as StepError.RouterDecision).component).toMatchObject({ name: "n" });
    expect(vi.mocked(recordOfNode).mock.calls[0]?.[1]).toBe("n");
  });

  it("a variant its switch has a case for leaves by it", async () => {
    const { deps } = setup();
    const withCases = casesNode([["A", { to: "case-a" }]]);

    const { out } = await run(withCases, { read: [], value: { variant: "A" } }, deps);

    expect(out).toMatchObject({ next: "case-a" });
  });

  it("a variant it has none for, or no class at all, fails the visit with what the toOneOf lacks", async () => {
    const withCases = casesNode([["A", { to: "case-a" }]]);
    const unknown = await run(withCases, { read: [], value: { variant: "Z" } }, setup().deps);
    const none = await run(withCases, { read: [] }, setup().deps);

    expect(unknown.error).toBeInstanceOf(ExecutionError.OutputInvalid);
    expect((unknown.error as Error).message).toBe(
      "n gave Z, which its .toOneOf([…]) has no branch for",
    );
    expect((none.error as Error).message).toBe(
      "n gave no class, which its .toOneOf([…]) has no branch for",
    );
  });

  it("a node that gave a variant but has no switch leaves by its one next step", async () => {
    const { deps } = setup();

    const { out } = await run(node, { read: [], value: { variant: "A" } }, deps);

    expect(out).toMatchObject({ next: "after" });
  });

  it("a finish ends the execution on its node with its output; a node that is none writes neither", async () => {
    const finished = await run(
      node,
      { read: [], finish: { output: { text: "done" } } },
      setup().deps,
    );
    const plain = await run(node, { read: [] }, setup().deps);

    expect(finished.out).toMatchObject({ finish: "n", output: { text: "done" } });
    expect("finish" in plain.out).toBe(false);
    expect("output" in plain.out).toBe(false);
  });

  it("the transcriptions of the files a node read are kept, and none when it read none", async () => {
    const withFiles = await run(node, { read: [], fileTranscripts: { f: "t" } }, setup().deps);
    const without = await run(node, { read: [] }, setup().deps);

    expect(withFiles.out.fileTranscripts).toEqual({ f: "t" });
    expect("fileTranscripts" in without.out).toBe(false);
  });

  it("the visit's records are the outcome's, and its side path is read from the node it moves to", async () => {
    const { deps } = setup();
    vi.mocked(recordsOf).mockReturnValue({ usage: [record(0.5, "records")] } as never);
    vi.mocked(sidePathAfter).mockReturnValue({ sidePath: ["s"] } as never);

    const { out } = await run(node, { read: [] }, deps);

    expect(out.usage).toEqual([record(0.5, "records")]);
    expect(out).toMatchObject({ sidePath: ["s"] });
    expect(vi.mocked(sidePathAfter).mock.calls[0]?.[2]).toBe("after");
  });

  it("a launch's own next step is no side path of the visit", async () => {
    const { deps } = setup();
    vi.mocked(launchFor).mockReturnValue({ launch: { maxItems: 1 } } as never);
    vi.mocked(launchEdgeOf).mockReturnValue({ to: "x" } as never);
    vi.mocked(launchTicketOf).mockReturnValue({ launchId: "L" } as never);
    vi.mocked(nextOfLaunch).mockReturnValue("<launch>");

    await run(node, { read: [] }, deps);

    expect(vi.mocked(sidePathAfter).mock.calls[0]?.[2]).toBeUndefined();
  });

  it("checks the bound dispatch failure when launching with an open undo entry", async () => {
    const { deps } = setup();
    const boundErr = new Error("earlier launch undid");
    const openEntry = {
      key: "k-1",
      node: "n",
      executionId: "e1",
      childPath: ["child"],
      status: "open",
      compensator: "u",
      openedAt: new Date(0),
    };
    const trees = {
      findByIdInTree: vi.fn(() =>
        Promise.resolve({
          failure: { kind: "error", name: "Error", message: boundErr.message },
          failedAt: "dispatch",
          isHeldBack: false,
        }),
      ),
    };
    vi.mocked(launchFor).mockReturnValue({ launch: { maxItems: 1 } } as never);
    vi.mocked(launchEdgeOf).mockReturnValue({ to: "x" } as never);
    vi.mocked(launchTicketOf).mockReturnValue({ launchId: "L" } as never);
    vi.mocked(nextOfLaunch).mockReturnValue("<launch>");
    vi.mocked(launchAttemptOf).mockResolvedValue(undefined);
    vi.mocked(caught).mockReturnValue({ usage: [] });
    vi.mocked(stepFrameOf).mockReturnValue({
      execution: { executionId: "e1", tenant: { tenantId: "t1" }, rootExecutionId: "r1" },
      step: { component: "component", idempotencyKey: "k" },
    } as never);

    await visitNode(
      { ...node, declaration: { kind: "action", options: {} } } as never,
      (() => Promise.resolve({ read: [], compensations: [openEntry] })) as never,
      { ...deps, compensation: { trees } } as never,
    )(stateOf(), undefined);

    expect(vi.mocked(caught).mock.calls).toEqual([]);
    expect(trees.findByIdInTree).toHaveBeenCalled();
  });

  it("does not read bound dispatch failure when not launching, even with an open undo entry", async () => {
    const { deps } = setup();
    const openEntry = {
      key: "k-1",
      node: "n",
      executionId: "e1",
      childPath: ["child"],
      status: "open",
      compensator: "u",
      openedAt: new Date(0),
    };
    const trees = { findByIdInTree: vi.fn(() => Promise.resolve(undefined)) };
    vi.mocked(launchFor).mockReturnValue(undefined);
    vi.mocked(launchAttemptOf).mockResolvedValue(undefined);
    vi.mocked(stepFrameOf).mockReturnValue({
      execution: { executionId: "e1", tenant: { tenantId: "t1" }, rootExecutionId: "r1" },
      step: { component: "component", idempotencyKey: "k" },
    } as never);

    await visitNode(
      { ...node, declaration: { kind: "action", options: {} } } as never,
      (() => Promise.resolve({ read: [], compensations: [openEntry] })) as never,
      { ...deps, compensation: { trees } } as never,
    )(stateOf(), undefined);

    expect(trees.findByIdInTree).not.toHaveBeenCalled();
  });
});

describe("#1356: what a visit tells its launch, its undo and its interrupted cleanups", () => {
  const framed = () => vi.mocked(runInFrame).mock.calls[0]?.[0];

  it("a launch is counted its deadline on the visit's clock and the config's signal, in the visit's frame and container", async () => {
    const { deps } = setup();
    const clock = { now: () => new Date("2026-11-21T12:00:00.000Z") };
    vi.mocked(extractRunContext).mockReturnValue({ clock } as never);
    vi.mocked(launchAttemptOf).mockResolvedValue(undefined);
    const interruption = new AbortController().signal;

    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), { signal: interruption });

    const site = vi.mocked(launchAttemptOf).mock.calls[0]?.[3];
    expect(site?.calendar).toStrictEqual({
      clock,
      interruption,
      frame: framed(),
      container: deps.container,
    });
  });

  it("the entries a child's finish moved up are taken with the instance's parts, in the visit's frame, onto the visit's own", async () => {
    const { deps } = setup();
    const withParts = { ...deps, compensation: { parts: true } };
    vi.mocked(compensationsOfVisit).mockResolvedValue({ compensations: ["own"] } as never);
    const taken = [{ key: "held" }];

    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [], compensations: taken })) as never,
      withParts as never,
    )(stateOf(), undefined);

    expect(withTaken).toHaveBeenCalledWith(
      { taken, parts: { parts: true }, frame: framed() },
      { compensations: ["own"] },
    );
  });

  it("a launch its dispatch stopped is handled where its join takes the error: with the visit's update, the state, frame, deps, clock and the cause", async () => {
    const { deps } = setup();
    const clock = { now: () => new Date("2026-11-21T12:00:00.000Z") };
    vi.mocked(extractRunContext).mockReturnValue({ clock } as never);
    const cause = new Error("calendar broke");
    vi.mocked(launchAttemptOf).mockResolvedValue({ failure: cause, stoppedBy: {} });
    vi.mocked(stoppedAtDispatch).mockResolvedValue({ handled: true } as never);
    const state = stateOf();

    const out = await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(state, undefined);

    expect(out).toEqual({ handled: true });
    const [visited, site] = vi.mocked(stoppedAtDispatch).mock.calls[0] ?? [];
    expect(visited).toMatchObject({ path: ["n"] });
    expect(site).toStrictEqual({ state, frame: framed(), deps, clock, cause });
  });

  it("a launch no one stopped ends the visit as it is, nothing handled", async () => {
    const { deps } = setup();
    vi.mocked(launchAttemptOf).mockResolvedValue(undefined);

    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);

    expect(stoppedAtDispatch).not.toHaveBeenCalled();
  });

  it("an application with a shutdown timeout bounds the cleanups of an interrupted step by it, on the run's clock; one without leaves them unbounded", async () => {
    const { deps } = setup();
    const sleep = vi.fn();
    vi.mocked(extractRunContext).mockReturnValue({
      clock: { now: () => new Date("2026-11-21T12:00:00.000Z"), sleep },
    } as never);
    const signal = new AbortController().signal;

    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      { ...deps, compensation: { interruptTimeout: 5000 } } as never,
    )(stateOf(), undefined);
    const bound = framed()?.services?.interruptBound;
    void bound?.sleep(250, signal);

    expect(bound?.timeout).toBe(5000);
    expect(sleep).toHaveBeenCalledWith(250, signal);

    vi.mocked(runInFrame).mockClear();
    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);
    expect(Object.keys(framed()?.services ?? {})).not.toContain("interruptBound");
  });

  it("an interrupted step's cleanup that threw is told to the observers with the step's event, the component, the reason and the error; none to tell is a resolved promise", async () => {
    const { deps } = setup();
    const onInterruptCleanupError = vi.fn(() => Promise.resolve());
    const reason = "shutdown";
    const error = new Error("cleanup broke");

    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      { ...deps, observer: { onInterruptCleanupError } } as never,
    )(stateOf(), undefined);
    await framed()?.services?.interruptCleanupFailed?.(reason as never, error);

    expect(onInterruptCleanupError).toHaveBeenCalledWith({
      event: true,
      component: "component",
      reason,
      error,
    });

    vi.mocked(runInFrame).mockClear();
    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);
    await expect(
      framed()?.services?.interruptCleanupFailed?.(reason as never, error),
    ).resolves.toBeUndefined();
  });

  it("handles unsettledCalls, boundForLaunch, passWait closing, executionSignal, monotonicNow, and visits.enter", async () => {
    const { deps } = setup();
    const unsettled = [{ tool: "t", argsDigest: "d", why: "withheld" }];
    const withUnsettled = await visitNode(
      node as never,
      (() => Promise.resolve({ read: [], unsettledCalls: unsettled })) as never,
      deps as never,
    )(stateOf(), undefined);
    expect(withUnsettled.unsettledCalls).toEqual(unsettled);
    expect(withUnsettled.unsettledCalls).not.toBe(unsettled);

    const withEmpty = await visitNode(
      node as never,
      (() => Promise.resolve({ read: [], unsettledCalls: [] })) as never,
      deps as never,
    )(stateOf(), undefined);
    expect("unsettledCalls" in withEmpty).toBe(false);

    const execSig = new AbortController().signal;
    const runSig = new AbortController().signal;
    const monotonicNow = vi.fn(() => 99);
    const enter = vi.fn(() => vi.fn());
    vi.mocked(extractRunContext).mockReturnValue({
      run: { runId: "run-1", signal: runSig, executionSignal: execSig },
      clock: { now: () => new Date("2026-11-21T12:00:00.000Z"), monotonicNow, sleep: vi.fn() },
    } as never);
    vi.mocked(runInFrame).mockClear();
    await visitNode(
      { ...node, declaration: { kind: "agent", options: {} } } as never,
      (() => Promise.resolve({ read: [] })) as never,
      {
        ...deps,
        compensation: { interruptTimeout: 500 },
        stepEntries: { visits: { enter } },
      } as never,
    )(stateOf(), undefined);
    expect(framed()?.services?.executionSignal).toBe(execSig);
    expect(framed()?.services?.interruptBound?.now?.()).toBe(99);
    expect(enter).toHaveBeenCalledWith(framed(), { isUndoable: false });

    vi.mocked(extractRunContext).mockReturnValue({
      run: { runId: "run-1", signal: undefined, executionSignal: undefined },
      clock: { now: () => new Date("2026-11-21T12:00:00.000Z"), monotonicNow, sleep: vi.fn() },
    } as never);
    vi.mocked(runInFrame).mockClear();
    await visitNode(
      node as never,
      (() => Promise.resolve({ read: [] })) as never,
      deps as never,
    )(stateOf(), undefined);
    expect("executionSignal" in (framed()?.services ?? {})).toBe(false);

    const closedErr = new Error("pass closing");
    expect(passWaitOf(undefined)).toBeUndefined();
    await expect(
      visitNode(
        node as never,
        vi.fn() as never,
        deps as never,
      )(stateOf(), {
        configurable: {
          agbossPassWait: {
            isClosing: true,
            settle: () => Promise.resolve(),
            closedError: () => closedErr,
          },
        },
      }),
    ).rejects.toBe(closedErr);
  });
});
