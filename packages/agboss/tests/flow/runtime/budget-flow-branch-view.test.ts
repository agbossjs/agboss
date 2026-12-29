import { usd } from "../../../src/units/index.js";
/**
 * #1366 (budget-flow shard) — what a branch of a launch watches of the budgets, each rule on its own over fakes:
 * the pass's `exhausted` signal stops the branch's step and its calls — unless a budget was exhausted before the
 * branch started, when its steps stop at their own check —, a service's spend the branch reports is counted at
 * once, and the branch's own signal is the execution's and the launch's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import type { ExecutionStateType } from "../../../src/flow/runtime/state.js";
import { countedServiceSpend } from "../../../src/flow/runtime/limits.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import { branchConfigOf, branchSignalOf } from "../../../src/flow/runtime/launch/branch-signal.js";
import {
  branchFrameOf,
  branchStateOf,
  withQuorumDeadline,
} from "../../../src/flow/runtime/launch/branch-view.js";
import { readInput } from "../../../src/flow/runtime/scope.js";
import { stepFrameAt } from "../../../src/flow/runtime/step-frame.js";

vi.mock("../../../src/flow/runtime/step-frame.js", () => ({ stepFrameAt: vi.fn() }));
vi.mock("../../../src/flow/runtime/limits.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/runtime/limits.js")>()),
  countedServiceSpend: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/scope.js", () => ({
  readInput: vi.fn(() => ({ fields: { read: true } })),
}));

const record = (costUsd: number, caller = "service"): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

function setup(options: { isExhausted?: boolean } = {}) {
  const exhausted = new AbortController();
  if (options.isExhausted === true) exhausted.abort();
  const execution = new AbortController();
  const live = { controller: new AbortController() };
  const limits = { budgets: { exhausted: exhausted.signal } };
  vi.mocked(stepFrameAt).mockImplementation(
    () => ({ execution: { signal: execution.signal, id: "e1" }, step: { step: true } }) as never,
  );
  const run = {
    node: { id: "n" },
    state: { runId: "run-1", path: ["a"] },
    config: undefined,
    ticket: { visitNumber: 2, nodeId: "n", copyNumber: 1, itemIndex: undefined },
    live,
    deps: { limits, graph: { graph: true } },
    services: [] as UsageRecord[],
    children: [],
    piiTokens: {},
    compensations: [],
  };
  return { run: run as never, plain: run, exhausted, execution, live, limits };
}

const view = { path: ["a", "b"] } as never;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(stepFrameAt).mockReset();
});

describe("#1366: the exhausted signal a branch watches", () => {
  it("is the pass's: its abort stops the step's signal, and the branch carries it for its own failure", () => {
    const { run, exhausted, execution } = setup();

    const out = branchFrameOf(run, view);

    expect(out.budgetStop).toBe(exhausted.signal);
    const signal = out.frame.execution.signal;
    expect(signal.aborted).toBe(false);
    exhausted.abort();
    expect(signal.aborted).toBe(true);
  });

  it("the step's own signal still stops it: the execution's cancel", () => {
    const { run, execution } = setup();

    const out = branchFrameOf(run, view);
    execution.abort();

    expect(out.frame.execution.signal.aborted).toBe(true);
  });

  it("a budget exhausted before the branch started is not watched: its steps stop at their own check", () => {
    const { run, execution } = setup({ isExhausted: true });

    const out = branchFrameOf(run, view);

    expect(Object.keys(out)).not.toContain("budgetStop");
    expect(out.frame.execution.signal).toBe(execution.signal);
  });

  it("the step's frame keeps what it was made with when the stop is added", () => {
    const { run } = setup();

    const out = branchFrameOf(run, view);

    expect(out.frame.execution).toMatchObject({ id: "e1" });
    expect(Object.isFrozen(out.frame.execution)).toBe(true);
    expect(out.frame.step).toEqual({ step: true });
  });
});

describe("#1366: the branch's own signal and the spend it reports", () => {
  it("its config's signal is the execution's and the launch's", () => {
    const { run, live } = setup();

    const out = branchFrameOf(run, view);

    expect(out.signal.aborted).toBe(false);
    live.controller.abort();
    expect(out.signal.aborted).toBe(true);
    expect(out.config.signal).toBe(out.signal);
  });

  it("a service's usage is counted at once under the node on the view's path, and is the branch's spend", () => {
    const { run, plain, limits } = setup();
    vi.mocked(countedServiceSpend).mockImplementation(
      (_l, _n, _p, spent) => ({ ...spent, counted: true }) as never,
    );

    const out = branchFrameOf(run, view);
    out.frame.services?.reportUsage?.(record(0.25));

    expect(countedServiceSpend).toHaveBeenCalledWith(limits, plain.node, ["a", "b"], record(0.25));
    expect(plain.services).toEqual([{ ...record(0.25), counted: true }]);
  });

  it("the failure a launcher's side path took in is the handled error of every branch it launched, whichever node it is", () => {
    const { run } = setup();
    const handled = { error: "e", handler: "h" } as never;
    const onSidePath = {
      path: ["a", "b"],
      sidePath: { next: "launcher", isAfterLimit: false, owed: [], handled },
    } as never;

    const out = branchFrameOf(run, onSidePath);
    const none = branchFrameOf(run, { path: ["a"], sidePath: null } as never);

    expect(out.frame.handledError).toBe(handled);
    expect(Object.keys(none.frame)).not.toContain("handledError");
  });

  it("a branch that is no item of a list has no item index on its step", () => {
    const { run } = setup();

    branchFrameOf(run, view);

    expect(Object.keys(vi.mocked(stepFrameAt).mock.calls[0]?.[0] ?? {})).not.toContain("itemIndex");
  });

  it("what its code reports — ended children, PII tokens, undone entries — is the branch's, and its input is read on its view", () => {
    const { run, plain } = setup();
    const services = branchFrameOf(run, view).frame.services ?? {};

    services.recordChild?.({ child: 1 } as never);
    services.keepPiiTokens?.({ a: "1" });
    services.keepPiiTokens?.({ b: "2" });
    services.keepCompensations?.(["e1"] as never);
    services.keepCompensations?.(["e2"] as never);
    const input = services.input?.();

    expect(plain.children).toEqual([{ child: 1 }]);
    expect(plain.piiTokens).toEqual({ a: "1", b: "2" });
    expect(plain.compensations).toEqual(["e1", "e2"]);
    expect(input).toEqual({ read: true });
    expect(readInput).toHaveBeenCalledWith({ graph: true }, plain.node, view);
  });

  it("the step is made at the branch's visit, copy and item", () => {
    const { run, plain } = setup();
    Object.assign(plain.ticket, { itemIndex: 3, copyNumber: 2 });

    branchFrameOf(run, view);

    expect(vi.mocked(stepFrameAt).mock.calls[0]?.[0]).toEqual({
      node: plain.node,
      visitNumber: 2,
      nodeId: "n",
      copyNumber: 2,
      itemIndex: 3,
    });
  });
});

describe("#1366: the state one branch runs on", () => {
  const state = {
    runId: "run-1",
    scope: { kept: true },
    visits: { n: 5, other: 1 },
    steps: 9,
    usage: [record(1, "before"), record(0.5, "loop")],
  };
  const ticket = { node: "n", visitNumber: 3, stepsBefore: 4, itemIndex: undefined };
  const launch = { launch: { items: undefined } };

  it("is the execution's at the launch, the node one visit back, the steps before it, and the siblings' spend after the execution's", () => {
    const view = branchStateOf(state as never, launch as never, ticket as never, [
      record(0.25, "sibling"),
    ]);

    expect(view.visits).toEqual({ n: 2, other: 1 });
    expect(view.steps).toBe(4);
    expect(view.usage.map((u) => u.caller)).toEqual(["before", "loop", "sibling"]);
    expect(view.scope).toEqual({ kept: true });
    expect(view.runId).toBe("run-1");
  });

  it("a branch with no sibling that ended yet spends only the execution's", () => {
    const view = branchStateOf(state as never, launch as never, ticket as never, []);

    expect(view.usage).toEqual(state.usage);
  });
});

describe("#1366: the deadline of the quorum a branch runs in", () => {
  const AT = Date.parse("2030-01-01T00:10:00.000Z");
  const OWN = "2030-01-01T00:10:00.040Z";
  const TENANT = { tenantId: "t1", weight: 1 };
  const stateWith = (quorumDeadlineAt?: string) => {
    const read: Pick<ExecutionStateType, "runId" | "contexts"> = {
      runId: "run-1",
      contexts: {
        tenant: TENANT,
        execution: {},
        ...(quorumDeadlineAt === undefined ? {} : { quorumDeadlineAt }),
      },
    };
    return read as Parameters<typeof withQuorumDeadline>[0];
  };

  it("a branch of a quorum with no deadline runs on the state it was given", () => {
    const given = stateWith();

    expect(withQuorumDeadline(given, undefined, 40)).toBe(given);
  });

  it("is the ticket's deadline moved by the time its branches waited in the tree's queue", () => {
    const view = withQuorumDeadline(stateWith(), AT, 40);

    expect(view.contexts).toEqual({ tenant: TENANT, execution: {}, quorumDeadlineAt: OWN });
    expect(view.runId).toBe("run-1");
  });

  it("an enclosing quorum's earlier deadline caps the inner one: the inner quorum cannot outlast the outer", () => {
    const outer = "2030-01-01T00:05:00.000Z";

    expect(withQuorumDeadline(stateWith(outer), AT, 40).contexts.quorumDeadlineAt).toBe(outer);
  });

  it("an enclosing quorum's later deadline leaves the inner one its own", () => {
    const outer = "2030-01-01T01:00:00.000Z";

    expect(withQuorumDeadline(stateWith(outer), AT, 40).contexts.quorumDeadlineAt).toBe(OWN);
  });

  it("the same instant on both is that instant", () => {
    expect(withQuorumDeadline(stateWith(OWN), AT, 40).contexts.quorumDeadlineAt).toBe(OWN);
  });
});

describe("branch-signal and branchFrameOf interrupt/tally services", () => {
  it("combines leaseSignal in branchSignalOf and respects executionSignal precedence in branchConfigOf", () => {
    const exec = new AbortController();
    const launch = new AbortController();
    const lease = new AbortController();
    const combined = branchSignalOf(exec.signal, launch.signal, lease.signal);
    expect(combined.aborted).toBe(false);
    lease.abort();
    expect(combined.aborted).toBe(true);

    const runExec = new AbortController();
    const runSig = new AbortController();
    const explicit = new AbortController();
    const fromRunExec = branchConfigOf(
      {
        configurable: {
          run: { runId: "r", signal: runSig.signal, executionSignal: runExec.signal },
        },
      } as never,
      launch.signal,
      "r",
    );
    expect(
      (fromRunExec.configurable as { run: { executionSignal: AbortSignal } }).run.executionSignal,
    ).toBe(runExec.signal);
    const fromExplicit = branchConfigOf(
      {
        configurable: {
          run: { runId: "r", signal: runSig.signal, executionSignal: runExec.signal },
        },
      } as never,
      launch.signal,
      "r",
      explicit.signal,
    );
    expect(
      (fromExplicit.configurable as { run: { executionSignal: AbortSignal } }).run.executionSignal,
    ).toBe(explicit.signal);
    const fromRunSig = branchConfigOf(
      { configurable: { run: { runId: "r", signal: runSig.signal } } } as never,
      launch.signal,
      "r",
    );
    expect(
      (fromRunSig.configurable as { run: { executionSignal: AbortSignal } }).run.executionSignal,
    ).toBe(runSig.signal);
  });

  it("#1843: a branch's code asks the execution's budgets, as a step of the path does", () => {
    const { run, plain, limits } = setup();
    const undo = vi.fn();
    const budgets = {
      reserve: vi.fn(() => undo),
      releaseReservation: vi.fn(),
      countersNow: vi.fn(() => []),
      remaining: vi.fn(() => 3),
      exhausted: new AbortController().signal,
    };
    Object.assign(plain, { deps: { ...plain.deps, limits: { ...limits, budgets } } });

    const { services } = branchFrameOf(run, view).frame;

    expect(services?.reserveBudget?.("k-1", 2, [])).toBe(undo);
    expect(budgets.reserve).toHaveBeenCalledWith("k-1", 2, []);
    services?.releaseBudgetReservation?.("k-1");
    expect(budgets.releaseReservation).toHaveBeenCalledWith("k-1");
    expect(services?.countersNow?.()).toEqual([]);
    expect(services?.remainingBudget?.()).toBe(3);
  });

  it("wires executionSignal, interrupt bound sleep/now/timeout/observer, and late-aware tally on branchFrameOf", async () => {
    const { run, plain, limits } = setup();
    const execSig = new AbortController().signal;
    const runSig = new AbortController().signal;
    const sleep = vi.fn(() => Promise.resolve());
    const monotonicNow = vi.fn(() => 42);
    const onInterruptCleanupError = vi.fn(() => Promise.resolve());
    const clock = Object.assign(Object.create(Clock.prototype) as Clock, { sleep, monotonicNow });
    Object.assign(plain, {
      config: {
        configurable: {
          clock,
          run: {
            runId: "run-1",
            signal: runSig,
            executionSignal: execSig,
          },
        },
      },
      deps: {
        ...plain.deps,
        compensation: { interruptTimeout: 1234 },
        observer: { onInterruptCleanupError },
      },
    });
    vi.mocked(countedServiceSpend).mockImplementation(
      (_l, _n, _p, r, isLate) => ({ ...r, isLate }) as never,
    );

    vi.mocked(stepFrameAt).mockReturnValueOnce({
      execution: {
        signal: runSig,
        executionId: "e1",
        threadId: "th-1",
        tenant: { tenantId: "t1" },
        workflow: { name: "w", version: "1" },
      },
      step: { step: true, component: { name: "n", kind: "action" } },
    } as never);
    const services = branchFrameOf(run, view).frame.services;
    if (services === undefined) throw new Error("expected services");
    expect(services.executionSignal).toBe(execSig);
    if (services.interruptBound === undefined) throw new Error("expected interruptBound");
    expect(services.interruptBound.timeout).toBe(1234);
    expect(services.interruptBound.now?.()).toBe(42);
    await services.interruptBound.sleep(10, runSig);
    expect(sleep).toHaveBeenCalledWith(10, runSig);
    expect(monotonicNow).toHaveBeenCalledOnce();
    const tallied = services.tally?.(record(0.1), true);
    expect(countedServiceSpend).toHaveBeenCalledWith(
      limits,
      plain.node,
      ["a", "b"],
      record(0.1),
      true,
    );
    expect(tallied).toMatchObject({ isLate: true });
    await services.interruptCleanupFailed?.("shutdown" as never, new Error("oops"));
    expect(onInterruptCleanupError).toHaveBeenCalledOnce();
  });
});
