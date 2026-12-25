/**
 * #1843 — an order booked, then paid at a gateway whose answer is lost, and cancelled. The booking always has its undo; the
 * payment has one in `refundable` and none in `final`. `did` is what the actions and their undos did, `sent` what left.
 */
import {
  Action,
  Application,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { byHand } from "../../helpers/by-hand.js";
import { onStart } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";

export const did: string[] = [];
export const sent: string[] = [];
/** How the gateway behaves: `lost`, its answer never comes; `slow`, it comes when `answer` says so,
 * and is given up with the signal; `deaf`, as `slow` but it hears no signal. */
export const gateway = {
  mode: "lost" as "lost" | "slow" | "deaf",
  /** Done while the booking is undone. */
  whileUnbooking: (): Promise<unknown> => Promise.resolve(),
  answer: byHand<{ id: string }>(),
};

export function resetOrder(): void {
  did.length = 0;
  sent.length = 0;
  gateway.mode = "lost";
  gateway.whileUnbooking = () => Promise.resolve();
  gateway.answer = byHand();
}

export const base = {
  timeout: seconds(30),
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
} as const;

/** Steps that only note what they did. */
export const noted = {
  ...base,
  effect: "at-least-once",
  reason: "it only notes that it ran",
} as const;

@Action({
  ...{ ...base, name: "unbook-action", description: "Cancels the booking" },
  deps: [Idempotency],
})
class Unbook {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await gateway.whileUnbooking();
    await this.idempotency.runOnce({
      ...{ name: "unbook", ttl: Ttl.Forever },
      execute: () => {
        did.push("unbooked");
        return Promise.resolve({});
      },
    });
  }
}

@Action({ ...noted, name: "book-action", description: "Books", compensateWith: Unbook })
export class Book {
  execute(): Promise<void> {
    did.push("booked");
    return Promise.resolve();
  }
}

@Action({ ...base, name: "refund-action", description: "Refunds", deps: [Idempotency] })
class Refund {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await this.idempotency.sendOnce({
      ...{ name: "refund", target: "bank", request: { order: 42 } },
      ...{ timeout: seconds(5), ttl: Ttl.Forever },
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Reconciliation.unknown("the bank cannot say"),
      ),
      send: () => {
        sent.push("refund");
        return Promise.resolve({ id: "re-1" });
      },
    });
    did.push("refunded");
  }
}

const pay = async (idempotency: Idempotency): Promise<void> => {
  const { result } = await idempotency.sendOnce({
    ...{ name: "charge", target: "bank", request: { order: 42 } },
    ...{ timeout: seconds(gateway.mode === "deaf" ? 25 : 5), ttl: Ttl.Forever },
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Reconciliation.unknown("the bank cannot say"),
    ),
    send: ({ signal }) => {
      sent.push("charge");
      if (gateway.mode === "lost") return Promise.reject(new Error("socket hang up"));
      if (gateway.mode === "slow")
        signal.addEventListener("abort", () => {
          gateway.answer.reject(new Error("aborted"));
        });
      return gateway.answer.promise;
    },
  });
  did.push(`paid ${result.id}`);
};

@Action({
  ...{ ...base, name: "refundable-pay-action", description: "Pays" },
  ...{ deps: [Idempotency], compensateWith: Refund },
})
class RefundablePay {
  constructor(private readonly idempotency: Idempotency) {}
  execute(): Promise<void> {
    return pay(this.idempotency);
  }
}

@Action({ ...base, name: "final-pay-action", description: "Pays", deps: [Idempotency] })
class FinalPay {
  constructor(private readonly idempotency: Idempotency) {}
  execute(): Promise<void> {
    return pay(this.idempotency);
  }
}

@Action({ ...noted, name: "next-action", description: "What follows the payment" })
export class Next {
  execute(): Promise<void> {
    did.push("next");
    return Promise.resolve();
  }
}

export const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
} as const;

/** `steps` in a row, then what follows the payment. */
export function orderWorkflow(
  name: string,
  first: Class,
  payment?: Class,
  last: Class = Next,
): { readonly start: Class; readonly workflow: Class } {
  @WorkflowStart({
    ...{ name: `${name}-workflow-start`, description: name },
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    ...{ name: `${name}-workflow-finish`, description: name },
    output: WorkflowStartTextDto,
  })
  class Finish {}
  const begun = onStart(Start)
    .toAction(first);
  const paid = payment === undefined ? begun : begun.toAction(payment);
  @Workflow({
    ...settings,
    name: `${name}-workflow`,
    flow: [paid.toAction(last)
      .toFinish(Finish)],
  })
  class OrderWorkflow {}
  return { start: Start, workflow: OrderWorkflow };
}

/** Booked, then paid; the payment has an undo. */
export const refundable = orderWorkflow("refundable", Book, RefundablePay);
/** Booked, then paid; the payment has none. */
export const final = orderWorkflow("final", Book, FinalPay);

/** Paid alone: nothing in the workflow has an undo. */
export const plain = orderWorkflow("plain", FinalPay);

@WorkflowStart({ name: "parent-workflow-start", description: "p", input: WorkflowStartTextDto })
export class ParentStart {}
@WorkflowFinish({ name: "parent-workflow-finish", description: "p", output: WorkflowStartTextDto })
class ParentFinish {}
@Workflow({
  ...settings,
  name: "parent-workflow",
  flow: [onStart(ParentStart)
    .toWorkflow(final.workflow)
    .toFinish(ParentFinish)],
})
class ParentWorkflow {}

@Application({
  name: "cancelled-call-application",
  version: "1.0.0",
  workflows: [refundable.workflow, final.workflow, plain.workflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  retention: { executionRecords: hours(24) },
})
export class CancelledCallApplication {}

/** An undo waits for 3 seconds at most: shorter than a payment may take. */
@Application({
  name: "short-undo-application",
  version: "1.0.0",
  workflows: [refundable.workflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  retention: { executionRecords: hours(24) },
  executionLimits: { compensationTimeout: seconds(3) },
})
export class ShortUndoApplication {}
