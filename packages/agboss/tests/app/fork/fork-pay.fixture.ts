import { Email, Text } from "../../../src/dto/index.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  AllowAmbientEffects,
  Application,
  ExecutionContext,
  Idempotency,
  PiiKind,
  PiiPolicy,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../helpers/flow.js";

/** Workflows a fork can do harm in: a charge under a business key, an undoable hold, a masked e-mail, a side path. */

/** What really happened outside, in order. */
export const outside: string[] = [];
export const flags = { shipFails: false };
export const seenHandled: unknown[] = [];

export class PayDto {
  @Text({ prompt: "the order" })
  orderId!: string;
  @Text({ prompt: "who pays" })
  payer!: string;
}
export class HoldDto {
  @Text({ prompt: "the hold" })
  holdId!: string;
}
export class PaidDto {
  @Text({ prompt: "the charge" })
  chargeId!: string;
}
export class SignupDto {
  @Email({ prompt: "the person's e-mail" })
  email!: string;
}

@PiiPolicy({
  name: "fork-email-pii-policy",
  description: "Hides e-mail addresses in what is stored",
  rules: [PiiKind.Email.mask()],
})
export class ForkEmailPiiPolicy {}

@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "release-action",
  description: "Releases the hold",
  effect: "idempotent",
  timeout: hours(1),
  input: { hold: HoldDto },
})
export class ReleaseAction {
  execute(input: { readonly hold: Tracked<HoldDto> }): void {
    outside.push(`release ${input.hold.holdId}`);
  }
}

@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "hold-action",
  description: "Holds the money",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { pay: PayDto },
  output: HoldDto,
  compensateWith: ReleaseAction,
})
export class HoldAction {
  execute(input: { readonly pay: Tracked<PayDto> }): HoldDto {
    outside.push(`hold h-${input.pay.orderId}`);
    return { holdId: `h-${input.pay.orderId}` };
  }
}

/** Charges once per business key: the order and who pays. */
@Action({
  name: "charge-action",
  description: "Charges once per order and payer",
  effect: "idempotent",
  timeout: hours(1),
  input: { pay: PayDto, hold: HoldDto },
  output: PaidDto,
  deps: [Idempotency],
})
export class ChargeAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(input: { readonly pay: Tracked<PayDto> }): Promise<PaidDto> {
    const { orderId, payer } = input.pay;
    const { result } = await this.idempotency.runOnce<{ chargeId: string }, { orderId: string }>({
      name: "charge",
      key: `charge:${orderId}:${payer}`,
      fingerprint: { orderId },
      ttl: hours(24),
      execute: () => {
        outside.push(`charge ${orderId} ${payer}`);
        return { chargeId: `c-${orderId}` };
      },
    });
    return result;
  }
}

/** Ships after the charge; fails when told to. */
@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "ship-action",
  description: "Ships",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { paid: PaidDto },
  output: PaidDto,
})
export class ShipAction {
  execute(input: { readonly paid: Tracked<PaidDto> }): PaidDto {
    if (flags.shipFails) throw new Error("no carrier");
    outside.push(`ship ${input.paid.chargeId}`);
    return { chargeId: input.paid.chargeId };
  }
}

@WorkflowStart({ name: "pay-workflow-start", description: "Pay", input: PayDto })
export class PayWorkflowStart {}
@WorkflowFinish({ name: "pay-workflow-finish", description: "Paid", output: PaidDto })
export class PayWorkflowFinish {}

@Workflow({
  name: "pay-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PayWorkflowStart)
      .toAction(HoldAction)
      .toAction(ChargeAction)
      .toAction(ShipAction)
      .toFinish(PayWorkflowFinish),
  ],
})
export class PayWorkflow {}

@Action({
  name: "greet-action",
  description: "Greets",
  effect: "read-only",
  timeout: hours(1),
  input: { person: SignupDto },
  output: PaidDto,
})
export class GreetAction {
  execute(): PaidDto {
    return { chargeId: "greeted" };
  }
}
@WorkflowStart({ name: "signup-workflow-start", description: "Sign up", input: SignupDto })
export class SignupWorkflowStart {}
@WorkflowFinish({ name: "signup-workflow-finish", description: "Done", output: PaidDto })
export class SignupWorkflowFinish {}
@Workflow({
  name: "signup-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(SignupWorkflowStart).toAction(GreetAction).toFinish(SignupWorkflowFinish)],
})
export class SignupWorkflow {}

@Action({
  name: "side-boom-action",
  description: "Fails",
  effect: "read-only",
  timeout: hours(1),
  input: { pay: PayDto },
  output: PaidDto,
})
export class SideBoomAction {
  execute(): never {
    throw new Error("boom");
  }
}
@Action({
  name: "side-first-action",
  description: "The first of the side path",
  effect: "read-only",
  timeout: hours(1),
  input: { pay: PayDto },
})
export class SideFirstAction {
  execute(): void {
    // the first visit of the side path
  }
}
@Action({
  name: "side-second-action",
  description: "The second of the side path: reads the failure it reacts to",
  effect: "read-only",
  timeout: hours(1),
  input: { pay: PayDto },
  output: PaidDto,
  deps: [ExecutionContext],
})
export class SideSecondAction {
  constructor(private readonly context: ExecutionContext) {}
  execute(): PaidDto {
    seenHandled.push(this.context.handledError?.error.code);
    return { chargeId: "side" };
  }
}
@WorkflowStart({ name: "side-workflow-start", description: "Side", input: PayDto })
export class SideWorkflowStart {}
@WorkflowFinish({ name: "side-workflow-finish", description: "Done", output: PaidDto })
export class SideWorkflowFinish {}
@WorkflowFinish({ name: "side-main-workflow-finish", description: "Done", output: PaidDto })
export class SideMainWorkflowFinish {}
@Workflow({
  name: "side-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SideWorkflowStart)
      .toAction(SideBoomAction)
      .onError(
        StepError,
        toAction(SideFirstAction).toAction(SideSecondAction).toFinish(SideWorkflowFinish),
      )
      .toFinish(SideMainWorkflowFinish),
  ],
})
export class SideWorkflow {}

const shared = {
  version: "1.0.0",
  retention: { executionRecords: hours(24) },
  workflows: [PayWorkflow, SignupWorkflow, SideWorkflow],
  budgets: TEST_BUDGETS,
};

@Application({ name: "fork-plain-application", ...shared })
export class PlainApplication {}

@Application({ name: "fork-masked-application", ...shared, piiPolicies: [ForkEmailPiiPolicy] })
export class MaskedApplication {}
