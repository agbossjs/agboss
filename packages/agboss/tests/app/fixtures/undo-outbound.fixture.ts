/** An application whose charge is undone by a refund that leaves the system (`Idempotency.sendOnce`), with and without PII policies. */
import {
  Action,
  Application,
  ChildPlacement,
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
import { onStart, toAction } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** Whom the calls are about: what a store may keep under a policy as `<email>` only. */
export const PAYER = "alice@example.com";

export const outbound = {
  /** The calls the other system got, in order. */
  sent: [] as string[],
  /** What happens once the charge was made (a cancel). */
  afterCharge: undefined as (() => Promise<unknown>) | undefined,
  /** Whether the refund throws before it sends anything. */
  isRefundFailing: false,
};

export function resetOutbound(): void {
  outbound.sent.length = 0;
  outbound.afterCharge = undefined;
  outbound.isRefundFailing = false;
}

const call = (idempotency: Idempotency, name: string) =>
  idempotency.sendOnce({
    name,
    target: "payments",
    request: { order: 42, email: PAYER },
    timeout: seconds(5),
    ttl: Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Promise.resolve(Reconciliation.unknown("not asked here")),
    ),
    send: () => {
      outbound.sent.push(name);
      return Promise.resolve({ id: name });
    },
  });

const step = {
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
} as const;

@Action({ name: "refund-action", description: "Refunds the order", ...step })
class RefundAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    if (outbound.isRefundFailing) throw new Error("the bank is closed");
    await call(this.idempotency, "refund");
  }
}

@Action({
  name: "charge-action",
  description: "Charges the order",
  ...step,
  compensateWith: RefundAction,
})
class ChargeAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await call(this.idempotency, "charge");
    await outbound.afterCharge?.();
  }
}

@Action({ name: "notice-action", description: "Tells the shop of the failure", ...step })
class NoticeAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<void> {
    await call(this.idempotency, "notice");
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

@PiiPolicy({ name: "emails-pii-policy", description: "Emails", rules: [PiiKind.Email.mask()] })
class EmailsPiiPolicy {}

/** Which workflows of an application list the policy: one is enough for every stored call to need a mask. */
export type Policies = "none" | "all" | "another workflow";

/** The flows of one application, each with the way its charge ends. */
export type UndoPart = "root" | "child" | "grandchild" | "far" | "join" | "side" | "commit";

type Flow = (start: Class, finish: Class) => unknown[];

/** An application with the policy where `policies` says, on SQLite or (the default) in memory. */
export function undoApplicationOf(name: string, policies: Policies, isSqlite: boolean) {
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
  const join = flowOf("join", (start, finish) => [
    onStart(start)
      .inParallel([toAction(ChargeAction), toAction(ShippingAction)])
      .join()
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
  const parts = { root, child, grandchild, far, join, side, commit };

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "UNDO_PII_SECRET" } }) } : {}),
    workflows: [...Object.values(parts), inner, middle, queued].map((part) => part.flow),
    budgets: TEST_BUDGETS,
    retention: { executionRecords: days(7) },
  })
  class UndoOutboundApplication {}
  const starts: Readonly<Record<UndoPart, Class>> = {
    root: root.start,
    child: child.start,
    grandchild: grandchild.start,
    far: far.start,
    join: join.start,
    side: side.start,
    commit: commit.start,
  };
  return { application: UndoOutboundApplication, starts };
}
