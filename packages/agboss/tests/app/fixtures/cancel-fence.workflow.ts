import { onEffectCommit } from "../../../src/infrastructure/in-memory-effect-writes.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  ExecutionContext,
  Idempotency,
  InMemoryFencedEffectRepository,
  Injectable,
  OutboundRecovery,
  Reconciliation,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  Observer,
  Ttl,
} from "../../../src/index.js";
import { hours, seconds, days } from "../../../src/units/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { gate } from "./fenced-effect.workflow.js";

/**
 * #909 — an order reserved (undone by a release, itself a fenced effect), then charged: through a
 * fenced effect, through an outbound call, and in a `ChildPlacement.AnyWorker` child. The charge
 * waits at the gate of `fenced-effect.workflow.ts` before its write — a live holder between its
 * tree's cancel request and its next renewal. Every write, request and undo is kept.
 */

/** What ran: the writes, the sends the other system took, the undo, what the step saw. */
export const seen = {
  reserved: [] as string[],
  charged: [] as string[],
  requests: [] as string[],
  released: [] as string[],
  refusals: [] as unknown[],
  fenced: [] as { readonly name: string; readonly outcome: string }[],
  /** #1694: how many steps wait for their abort, and why each was aborted. */
  waiting: [] as unknown[],
  /** #1694: every run of `wait-for-abort-action` that failed with `behaviour.failWith`. */
  failing: [] as unknown[],
  /** #1694: every `onExecutionPause` the application heard. */
  pauses: [] as { readonly isExternallyPaused: boolean }[],
  calls: [] as {
    readonly name: string;
    readonly outcome: string;
    readonly status: string;
    readonly attempt: number;
  }[],
};

export function resetSeen(): void {
  for (const list of Object.values(seen)) list.length = 0;
}

/** What a step does when its write is refused by the cancel: it lets the error go, or swallows it. */
export const behaviour = {
  isSwallowing: false,
  /** #1694: what `wait-for-abort-action` fails with at once, a business failure; none: it waits. */
  failWith: undefined as Error | undefined,
  /** #1700: what `wait-for-abort-action` fails with once its run is aborted (a failure after the abort). */
  failAfterAbortWith: undefined as Error | undefined,
};

export class ReservationDto {
  @Text({ prompt: "the reservation's id" })
  reservationId!: string;
}

export class ReceiptDto {
  @Text({ prompt: "the receipt" })
  receipt!: string;
}

/**
 * #1694 — a hold at the parking point: the holder of a tree an operator's pause froze has its pass's
 * paused result, and has not yet looked at the tree's cancel. Its paused event is awaited, so a
 * test that arms the hold has the holder wait there — deterministically, not by module load timing.
 */
export const parkingHold = {
  /** What the next parking holder waits for; disarmed once taken. */
  gate: undefined as Promise<void> | undefined,
  /** Told when a holder reached the hold. */
  reached: undefined as (() => void) | undefined,
};

/** Arms the parking hold: resolves once a holder waits there, `release` lets it go. */
export function armParkingHold(): { readonly isReached: Promise<void>; release(): void } {
  let release = (): void => undefined;
  parkingHold.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const isReached = new Promise<void>((resolve) => {
    parkingHold.reached = resolve;
  });
  return {
    isReached,
    release: () => {
      release();
    },
  };
}

export function resetParkingHold(): void {
  parkingHold.gate = undefined;
  parkingHold.reached = undefined;
}

/** Keeps the audit events of the fenced writes and the calls. */
@Observer()
export class CancelFenceObserver {
  async onExecutionPause(event: { readonly isExternallyPaused: boolean }): Promise<void> {
    seen.pauses.push({ isExternallyPaused: event.isExternallyPaused });
    const { gate } = parkingHold;
    if (gate === undefined || !event.isExternallyPaused) return;
    parkingHold.gate = undefined;
    parkingHold.reached?.();
    await gate;
  }

  onIdempotencyRun(event: { readonly name: string; readonly outcome: string }): void {
    seen.fenced.push({ name: event.name, outcome: event.outcome });
  }
  onOutboundCall(event: {
    readonly name: string;
    readonly outcome: string;
    readonly status: string;
    readonly attempt: number;
  }): void {
    seen.calls.push({
      name: event.name,
      outcome: event.outcome,
      status: event.status,
      attempt: event.attempt,
    });
  }
}

/** The undo of a reservation: a fenced effect of its own, which a cancel never refuses. */
@Action({
  timeout: hours(1),
  name: "release-reservation-action",
  description: "Releases the reservation, through a fenced effect",
  effect: "idempotent",
  input: { reservation: ReservationDto },
  deps: [Idempotency],
})
export class ReleaseReservationAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly reservation: Tracked<ReservationDto> }): Promise<void> {
    const { reservationId } = input.reservation;
    await this.idempotency.runOnce({
      name: "release",
      ttl: hours(24),
      execute: () => {
        onEffectCommit(() => seen.released.push(reservationId));
        return { reservationId };
      },
    });
  }
}

@Action({
  timeout: hours(1),
  name: "reserve-order-action",
  description: "Reserves the order; its undo releases it",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: ReservationDto,
  compensateWith: ReleaseReservationAction,
})
export class ReserveOrderAction {
  execute(input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<ReservationDto> {
    seen.reserved.push(input.message.text);
    return Promise.resolve({ reservationId: `reservation-${input.message.text}` });
  }
}

/** Runs `write`; a refusal by the cancel is what the step saw — swallowed when the lever says so. */
async function charged(write: () => Promise<ReceiptDto>): Promise<ReceiptDto> {
  await gate("before");
  try {
    return await write();
  } catch (error) {
    seen.refusals.push(error);
    if (!behaviour.isSwallowing) throw error;
    return { receipt: "swallowed" };
  }
}

@Action({
  timeout: hours(1),
  name: "charge-reservation-action",
  description: "Charges the reservation through a fenced effect",
  effect: "idempotent",
  input: { reservation: ReservationDto },
  output: ReceiptDto,
  deps: [Idempotency],
})
export class ChargeReservationAction {
  constructor(private readonly idempotency: Idempotency) {}

  execute(input: { readonly reservation: Tracked<ReservationDto> }): Promise<ReceiptDto> {
    const { reservationId } = input.reservation;
    return charged(async () => {
      const outcome = await this.idempotency.runOnce({
        name: "charge",
        ttl: hours(24),
        execute: () => {
          onEffectCommit(() => seen.charged.push(reservationId));
          return { receipt: `charged ${reservationId}` };
        },
      });
      return outcome.result;
    });
  }
}

@Action({
  timeout: hours(1),
  name: "pay-reservation-action",
  description: "Pays the reservation through a call that leaves the system",
  effect: "idempotent",
  input: { reservation: ReservationDto },
  output: ReceiptDto,
  deps: [Idempotency],
})
export class PayReservationAction {
  constructor(private readonly idempotency: Idempotency) {}

  execute(input: { readonly reservation: Tracked<ReservationDto> }): Promise<ReceiptDto> {
    const { reservationId } = input.reservation;
    return charged(async () => {
      const outcome = await this.idempotency.sendOnce({
        name: "pay",
        target: "payments",
        operation: "charge",
        request: { reservationId },
        timeout: seconds(15),
        ttl: hours(48),
        send: () => {
          seen.requests.push(reservationId);
          return { receipt: `paid ${reservationId}` };
        },
        recovery: OutboundRecovery.permanentLookup<never>(() => Reconciliation.notExecuted()),
      });
      return outcome.result;
    });
  }
}

@Action({
  timeout: hours(1),
  name: "charge-text-action",
  description: "Charges the order of a child through a fenced effect",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  output: ReceiptDto,
  deps: [Idempotency],
})
export class ChargeTextAction {
  constructor(private readonly idempotency: Idempotency) {}

  execute(input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<ReceiptDto> {
    const { text } = input.message;
    return charged(async () => {
      const outcome = await this.idempotency.runOnce({
        name: "charge",
        ttl: hours(24),
        execute: () => {
          onEffectCommit(() => seen.charged.push(text));
          return { receipt: `charged ${text}` };
        },
      });
      return outcome.result;
    });
  }
}

/**
 * #1694 — a step that writes nothing and ends only when its run is aborted, with the abort's reason:
 * a run a cancel reaches before its holder was told of a pause asked elsewhere.
 */
@Action({
  timeout: hours(1),
  name: "wait-for-abort-action",
  description: "Waits until its run is aborted",
  effect: "read-only",
  input: { reservation: ReservationDto },
  output: ReceiptDto,
  deps: [ExecutionContext],
})
export class WaitForAbortAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(): Promise<ReceiptDto> {
    const { signal } = this.executionContext;
    if (behaviour.failWith !== undefined) {
      // at the gate first when a test holds it: the failure comes after what the test did meanwhile
      await gate("before");
      seen.failing.push(behaviour.failWith);
      throw behaviour.failWith;
    }
    seen.waiting.push("waiting");
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
    });
    seen.waiting.push(signal.reason);
    const { failAfterAbortWith } = behaviour;
    if (failAfterAbortWith !== undefined) {
      seen.failing.push(failAfterAbortWith);
      throw failAfterAbortWith;
    }
    throw signal.reason;
  }
}

@WorkflowStart({
  name: "fence-wait-start-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class FenceWaitStart {}
@WorkflowFinish({
  name: "fence-wait-finish-workflow-finish",
  description: "Done",
  output: ReceiptDto,
})
export class FenceWaitFinish {}

@Workflow({
  name: "fence-wait-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FenceWaitStart)
      .toAction(ReserveOrderAction)
      .toAction(WaitForAbortAction)
      .toFinish(FenceWaitFinish),
  ],
})
export class FenceWaitWorkflow {}

@WorkflowStart({
  name: "fence-charge-start-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class FenceChargeStart {}
@WorkflowStart({
  name: "fence-pay-start-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class FencePayStart {}
@WorkflowStart({
  name: "fence-child-start-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class FenceChildStart {}
@WorkflowStart({
  name: "fence-far-start-workflow-start",
  description: "An order",
  input: WorkflowStartTextDto,
})
export class FenceFarStart {}
@WorkflowFinish({
  name: "fence-charge-finish-workflow-finish",
  description: "Done",
  output: ReceiptDto,
})
export class FenceChargeFinish {}
@WorkflowFinish({
  name: "fence-pay-finish-workflow-finish",
  description: "Done",
  output: ReceiptDto,
})
export class FencePayFinish {}
@WorkflowFinish({
  name: "fence-child-finish-workflow-finish",
  description: "Done",
  output: ReceiptDto,
})
export class FenceChildFinish {}
@WorkflowFinish({
  name: "fence-far-finish-workflow-finish",
  description: "Done",
  output: ReceiptDto,
})
export class FenceFarFinish {}

@Workflow({
  name: "fence-charge-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(FenceChargeStart)
      .toAction(ReserveOrderAction)
      .toAction(ChargeReservationAction)
      .toFinish(FenceChargeFinish),
  ],
})
export class FenceChargeWorkflow {}

@Workflow({
  name: "fence-pay-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(FencePayStart)
      .toAction(ReserveOrderAction)
      .toAction(PayReservationAction)
      .toFinish(FencePayFinish),
  ],
})
export class FencePayWorkflow {}

@Workflow({
  placement: ChildPlacement.AnyWorker,
  name: "fence-child-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(FenceChildStart)
    .toAction(ChargeTextAction)
    .toFinish(FenceChildFinish)],
})
export class FenceChildWorkflow {}

@Workflow({
  name: "fence-far-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(FenceFarStart)
    .toWorkflow(FenceChildWorkflow)
    .toFinish(FenceFarFinish)],
})
export class FenceFarWorkflow {}

@Application({
  name: "cancel-fence-application",
  version: "1.0.0",
  workflows: [FenceChargeWorkflow, FencePayWorkflow, FenceFarWorkflow, FenceWaitWorkflow],
  observers: [CancelFenceObserver],
  budgets: TEST_BUDGETS,
  providers: [InMemoryFencedEffectRepository],
  // #1700: the kept record of a tree ended at rest holds its values (never a header written after its keys went)
  retention: { executionRecords: hours(24) },
})
export class CancelFenceApplication {}
