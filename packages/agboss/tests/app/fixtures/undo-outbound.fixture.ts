/** An application whose charge is undone by a refund that leaves the system (`Idempotency.sendOnce`), with and without PII policies. */
import {
  Action,
  Application,
  ChildPlacement,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  PiiKind,
  PiiPolicy,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toWorkflow } from "../../helpers/flow.js";
import { until } from "../../helpers/until.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** Whom the calls are about: what a store may keep under a policy as `<email>` only. */
export const PAYER = "alice@example.com";

/** What an undo reads of its place in the tree. */
interface RefundPlace {
  readonly executionId: string;
  readonly parent: string | undefined;
  readonly launchedBy: string | undefined;
  readonly root: string;
  readonly depth: number;
}

/** Where a refund may hang. */
export type HangsAt = "begun" | "sent" | "answered";

export const outbound = {
  /** The calls the other system got, in order. */
  sent: [] as string[],
  /** What happens once the charge was made (a cancel). */
  afterCharge: undefined as (() => Promise<unknown>) | undefined,
  /** What happens once the shop was told (a cancel). */
  afterNotice: undefined as (() => Promise<unknown>) | undefined,
  /** What happens in the undo before its refund is sent (an erasure). */
  beforeRefund: undefined as (() => Promise<unknown>) | undefined,
  /** Whether the refund throws before it sends anything. */
  isRefundFailing: false,
  /** Whether the refund is sent and never answered: its outcome is unknown. */
  isRefundUnanswered: false,
  /** Where the first refund hangs until its instance stops: not sent yet, sent and not answered, or answered and kept. */
  hangsOnce: undefined as HangsAt | undefined,
  /** Whether the refund first counts itself under its step's own key (`runOnce`), and how often it did. */
  isCounted: false,
  counted: 0,
  /** Whether the refund first writes a result about the payer (`runOnce`). */
  isNoted: false,
  /** Which branches of a join are at work, and those that were when the first of them ended. */
  working: new Set<string>(),
  workedTogether: [] as readonly string[],
  /** Whether the charge of a join is over. */
  isCharged: false,
  /** Whether a child charged and waits to be stopped. */
  isWaiting: false,
  /** The instance that ran the charge. */
  chargedOn: undefined as string | undefined,
  /** The instances that ran the refund, in order. */
  refundOn: [] as string[],
  /** Where the refund ran: its execution, the one that launched it, its root and its level. */
  refundRan: undefined as RefundPlace | undefined,
};

export function resetOutbound(): void {
  outbound.sent.length = 0;
  outbound.afterCharge = undefined;
  outbound.afterNotice = undefined;
  outbound.beforeRefund = undefined;
  outbound.isRefundFailing = false;
  outbound.isRefundUnanswered = false;
  outbound.hangsOnce = undefined;
  outbound.isNoted = false;
  outbound.isCounted = false;
  outbound.counted = 0;
  outbound.refundRan = undefined;
  outbound.refundOn = [];
  outbound.chargedOn = undefined;
  outbound.isWaiting = false;
  outbound.isCharged = false;
  outbound.working.clear();
  outbound.workedTogether = [];
}

/** Waits for `signal`, once, when the refund hangs there. */
async function hung(at: HangsAt, signal: AbortSignal): Promise<void> {
  if (outbound.hangsOnce !== at) return;
  outbound.hangsOnce = undefined;
  await new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
  });
}

/** A branch of a join at work: it goes on once the other one is at work too. */
async function besides(name: string): Promise<void> {
  outbound.working.add(name);
  await until(() => outbound.working.size === 2, "both branches to be at work");
}
/** The first branch of a join that ends: who was at work then. */
const firstEnds = (): void => {
  if (outbound.workedTogether.length === 0) outbound.workedTogether = [...outbound.working].sort();
};
/** Resolves once `signal` aborts. */
const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => {
      resolve();
    });
  });

const call = (idempotency: Idempotency, name: string) =>
  idempotency.sendOnce({
    name,
    target: "payments",
    request: { order: 42, email: PAYER },
    timeout: seconds(5),
    ttl: Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      // the other system knows every call it got
      Promise.resolve(
        outbound.sent.includes(name) && !outbound.isRefundUnanswered
          ? Reconciliation.completed({ id: name })
          : Reconciliation.unknown("not asked here"),
      ),
    ),
    send: async ({ signal }) => {
      outbound.sent.push(name);
      if (name === "refund") await hung("sent", signal);
      if (name === "refund" && outbound.isRefundUnanswered) throw new Error("the line went dead");
      return { id: name };
    },
  });

const step = {
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
} as const;

@Action({
  name: "refund-action",
  description: "Refunds the order",
  ...step,
  deps: [Idempotency, ExecutionContext],
})
class RefundAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(): Promise<void> {
    const { executionId, parent, root, depth } = this.executionContext;
    outbound.refundOn.push(this.executionContext.application.instanceId);
    outbound.refundRan = {
      executionId,
      parent: parent?.executionId,
      launchedBy: parent?.step.nodeId,
      root: root.executionId,
      depth,
    };
    if (outbound.isNoted)
      await this.idempotency.runOnce({
        name: "note",
        key: "order:42",
        withoutFingerprint: true,
        ttl: Ttl.Forever,
        execute: () => ({ email: PAYER }),
      });
    if (outbound.isCounted)
      await this.idempotency.runOnce({
        name: "count",
        ttl: Ttl.Forever,
        execute: () => ({ counted: (outbound.counted += 1) }),
      });
    await outbound.beforeRefund?.();
    await hung("begun", this.executionContext.signal);
    if (outbound.isRefundFailing) throw new Error("the bank is closed");
    await call(this.idempotency, "refund");
    await hung("answered", this.executionContext.signal);
  }
}

@Action({
  name: "charge-action",
  description: "Charges the order",
  ...step,
  deps: [Idempotency, ExecutionContext],
  compensateWith: RefundAction,
})
class ChargeAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(): Promise<void> {
    const { application, workflow, signal } = this.executionContext;
    outbound.chargedOn = application.instanceId;
    const isJoined = workflow.name.includes("-join");
    if (isJoined) await besides("charge");
    await call(this.idempotency, "charge");
    // still in flight when its sibling fails, which stops the launch
    if (workflow.name.includes("-join-in-flight")) await aborted(signal);
    await outbound.afterCharge?.();
    if (isJoined) firstEnds();
    outbound.isCharged = true;
  }
}

@Action({ name: "notice-action", description: "Tells the shop of the failure", ...step })
class NoticeAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await call(this.idempotency, "notice");
    await outbound.afterNotice?.();
  }
}

@Action({ name: "confirm-action", description: "Confirms the order", ...step })
class ConfirmAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await call(this.idempotency, "confirm");
  }
}

@Action({
  name: "held-charge-action",
  description: "Charges the order until it is confirmed",
  ...step,
  compensateWith: RefundAction,
  committedBy: ConfirmAction,
})
class HeldChargeAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await call(this.idempotency, "charge");
  }
}

@Action({
  name: "shipping-action",
  description: "Fails: nothing to ship",
  effect: "read-only",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class ShippingAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("nothing to ship"));
  }
}

@Action({
  name: "packing-action",
  description: "Fails after the refund was made by hand",
  effect: "read-only",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class PackingAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("nothing to pack"));
  }
}

/** An action with no effect of its own. */
const quiet = {
  effect: "read-only",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
} as const;

@Action({
  name: "waiting-action",
  description: "Waits until it is stopped",
  ...quiet,
  deps: [ExecutionContext],
})
class WaitingAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(): Promise<void> {
    const { signal } = this.executionContext;
    outbound.isWaiting = true;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
    });
  }
}

/** Until the child beside it charged and waits. */
const childWaits = () => until(() => outbound.isWaiting, "the child to wait after its charge");

@Action({
  name: "beside-failure-action",
  description: "Fails after the charge beside it",
  ...quiet,
})
class BesideFailureAction {
  async execute(): Promise<void> {
    await besides("sibling");
    await until(() => outbound.isCharged, "the charge to be over");
    throw new Error("nothing to ship");
  }
}

@Action({
  name: "early-failure-action",
  description: "Fails before the charge beside it",
  ...quiet,
})
class EarlyFailureAction {
  async execute(): Promise<void> {
    await besides("sibling");
    await until(() => outbound.sent.includes("charge"), "the charge to be sent");
    firstEnds();
    throw new Error("nothing to ship");
  }
}

@Action({ name: "late-failure-action", description: "Fails beside a charged child", ...quiet })
class LateFailureAction {
  async execute(): Promise<void> {
    await childWaits();
    throw new Error("nothing to ship");
  }
}

@Action({ name: "late-action", description: "Answers beside a charged child", ...quiet })
class LateAction {
  async execute(): Promise<void> {
    await childWaits();
  }
}

@PiiPolicy({ name: "emails-pii-policy", description: "Emails", rules: [PiiKind.Email.mask()] })
class EmailsPiiPolicy {}

/** Which workflows of an application list the policy: one is enough for every stored call to need a mask. */
export type Policies = "none" | "all" | "another workflow";

/** The flows of one application, each with the way its charge ends. */
export type UndoPart =
  | "root"
  | "child"
  | "grandchild"
  | "far"
  | "farther"
  | "below"
  | "deepBelow"
  | "join"
  | "joinInFlight"
  | "side"
  | "commit"
  | "finished"
  | "handled"
  | "branch"
  | "two"
  | "within"
  | "byHand"
  | "cut"
  | "cutQuorum";

type Flow = (start: Class, finish: Class) => unknown[];

/** An application with the policy where `policies` says, on SQLite or (the default) in memory. */
export function undoApplicationOf(
  name: string,
  policies: Policies,
  isSqlite: boolean,
): { readonly application: Class; readonly starts: Readonly<Record<UndoPart, Class>> } {
  const flowOf = (part: string, flow: Flow, placement?: ChildPlacement) => {
    const text = { description: `${name} ${part}` };
    const isMasked = policies === "all" || (policies !== "none" && part === "commit");
    @WorkflowStart({
      name: `${name}-${part}-workflow-start`,
      ...text,
      input: WorkflowStartTextDto,
    })
    class PartWorkflowStart {}
    @WorkflowFinish({
      name: `${name}-${part}-workflow-finish`,
      ...text,
      output: WorkflowStartTextDto,
    })
    class PartWorkflowFinish {}
    @Workflow({
      name: `${name}-${part}-workflow`,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      piiPolicies: isMasked ? [EmailsPiiPolicy] : [],
      ...(placement === undefined ? {} : { placement }),
      flow: flow(PartWorkflowStart, PartWorkflowFinish) as never,
    })
    class PartWorkflow {}
    return { start: PartWorkflowStart, flow: PartWorkflow };
  };
  const failing: Flow = (start, finish) => [
    onStart(start).toAction(ChargeAction).toAction(ShippingAction).toFinish(finish),
  ];
  const root = flowOf("root", failing);
  const inner = flowOf("inner", failing);
  const queued = flowOf("queued", failing, ChildPlacement.AnyWorker);
  const launching =
    (flow: Class): Flow =>
    (start, finish) => [onStart(start).toWorkflow(flow).toFinish(finish)];
  const child = flowOf("child", launching(inner.flow));
  const middle = flowOf("middle", launching(inner.flow));
  const grandchild = flowOf("grandchild", launching(middle.flow));
  const far = flowOf("far", launching(queued.flow));
  const between = flowOf("between", launching(queued.flow));
  const farther = flowOf("farther", launching(between.flow));
  // a queued child whose own child charges: undone under the queued child's lease
  const queuedAbove = flowOf("queued-above", launching(inner.flow), ChildPlacement.AnyWorker);
  const below = flowOf("below", launching(queuedAbove.flow));
  // the same with a child between the root and the queued one, and one between that and the charge
  const queuedHigh = flowOf("queued-high", launching(middle.flow), ChildPlacement.AnyWorker);
  const highest = flowOf("highest", launching(queuedHigh.flow));
  const deepBelow = flowOf("deep-below", launching(highest.flow));
  const joinOf = (part: string, sibling: Class) =>
    flowOf(part, (start, finish) => [
      onStart(start)
        .inParallel([toAction(ChargeAction), toAction(sibling)])
        .join()
        .toFinish(finish),
    ]);
  const join = joinOf("join", BesideFailureAction);
  const joinInFlight = joinOf("join-in-flight", EarlyFailureAction);
  // a child that charged and finished: its charge is its parent's to undo
  const charged = flowOf("charged", (start, finish) => [
    onStart(start).toAction(ChargeAction).toFinish(finish),
  ]);
  const wrapped = flowOf("wrapped", launching(charged.flow));
  const thenHandled =
    (flow: Class): Flow =>
    (start, finish) => [
      onStart(start)
        .toWorkflow(flow)
        .toAction(ShippingAction)
        .onError(Error, toAction(NoticeAction).toFinish(finish))
        .toFinish(finish),
    ];
  const finished = flowOf("finished", (start, finish) => [
    onStart(start).toWorkflow(charged.flow).toAction(ShippingAction).toFinish(finish),
  ]);
  const handled = flowOf("handled", thenHandled(charged.flow));
  const branch = flowOf("branch", (start, finish) => [
    onStart(start)
      .inParallel([toWorkflow(charged.flow), toAction(ShippingAction)])
      .join()
      .toFinish(finish),
  ]);
  const two = flowOf("two", thenHandled(wrapped.flow));
  const within = flowOf("within", launching(handled.flow));
  // the refund is a step of the flow's own side path; when it fails, somebody refunds by hand
  const byHand = flowOf("by-hand", (start, finish) => [
    onStart(start)
      .toAction(ChargeAction)
      .toAction(ShippingAction)
      .onError(
        Error,
        toAction(RefundAction)
          .onError(Error, toAction(NoticeAction).toAction(PackingAction).toFinish(finish))
          .toFinish(finish),
      )
      .toFinish(finish),
  ]);
  const side = flowOf("side", (start, finish) => [
    onStart(start)
      .toAction(ShippingAction)
      .onError(Error, toAction(NoticeAction).toFinish(finish))
      .toFinish(finish),
  ]);
  const commit = flowOf("commit", (start, finish) => [
    onStart(start).toAction(HeldChargeAction).toAction(ConfirmAction).toFinish(finish),
  ]);
  // a child that charged and waits: its sibling's failure, or its answer, cuts it short
  const waiting = flowOf("waiting", (start, finish) => [
    onStart(start).toAction(ChargeAction).toAction(WaitingAction).toFinish(finish),
  ]);
  const cut = flowOf("cut", (start, finish) => [
    onStart(start)
      .inParallel([toWorkflow(waiting.flow), toAction(LateFailureAction)])
      .join()
      .onError(Error, toAction(NoticeAction).toFinish(finish))
      .toFinish(finish),
  ]);
  const cutQuorum = flowOf("cut-quorum", (start, finish) => [
    onStart(start)
      .inParallel([toWorkflow(waiting.flow), toAction(LateAction)])
      .joinQuorum({ min: 1 })
      .toFinish(finish),
  ]);
  const parts = {
    root,
    child,
    grandchild,
    far,
    farther,
    below,
    deepBelow,
    join,
    joinInFlight,
    side,
    commit,
    finished,
    handled,
    branch,
    two,
    within,
    byHand,
    cut,
    cutQuorum,
  };

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "UNDO_PII_SECRET" } }) } : {}),
    workflows: [
      ...Object.values(parts),
      inner,
      middle,
      queued,
      queuedAbove,
      queuedHigh,
      highest,
      between,
      charged,
      wrapped,
      waiting,
    ].map((part) => part.flow),
    budgets: TEST_BUDGETS,
    retention: { executionRecords: days(7) },
  })
  class UndoOutboundApplication {}
  const starts: Readonly<Record<UndoPart, Class>> = {
    root: root.start,
    child: child.start,
    grandchild: grandchild.start,
    far: far.start,
    farther: farther.start,
    below: below.start,
    deepBelow: deepBelow.start,
    join: join.start,
    joinInFlight: joinInFlight.start,
    finished: finished.start,
    handled: handled.start,
    branch: branch.start,
    two: two.start,
    within: within.start,
    byHand: byHand.start,
    cut: cut.start,
    cutQuorum: cutQuorum.start,
    side: side.start,
    commit: commit.start,
  };
  return { application: UndoOutboundApplication, starts };
}
