import { Text } from "../../../src/dto/index.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  Agent,
  AllowAmbientEffects,
  Application,
  DecidedBy,
  ExecutionContext,
  GuardrailVerdict,
  Idempotency,
  inline,
  InputGuardrail,
  listOf,
  OutboundRecovery,
  PiiAction,
  Reconciliation,
  Router,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toFinish } from "../../flow/fixtures/paths.js";
import {
  ChargeAction,
  HoldAction,
  outside,
  PaidDto,
  PayDto,
  ShipAction,
} from "./fork-pay.fixture.js";

/** What a live fork must not go past unasked: a check, a guardrail, a router, a child that undid its work. */

const common = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

export class LiveExecutionContext extends ExecutionContext {
  @Text({ optional: true })
  plan?: string;
  @Text({ optional: true, sensitive: PiiAction.tokenize() })
  userId?: string;
  @Text({ optional: true, sensitive: PiiAction.tokenize() })
  user_id?: string;
}

/** A card as a list of them holds it: its number is sensitive, under a label with an underscore. */
export class CardDto {
  @Text({ prompt: "the number", sensitive: PiiAction.tokenize() })
  card_token!: string;
}
export class AccountDto {
  @Text({ prompt: "the account" })
  accountId!: string;
}

/** Reads for its caller: no router, no guardrail, no check, and still nobody else's. */
@Action({
  name: "load-account-action",
  description: "Loads the caller's account",
  effect: "read-only",
  timeout: hours(1),
  input: { pay: PayDto },
  output: AccountDto,
  deps: [ExecutionContext],
})
export class LoadAccountAction {
  constructor(private readonly context: ExecutionContext) {}
  execute(): AccountDto {
    return { accountId: `account of ${(this.context as LiveExecutionContext).plan ?? "nobody"}` };
  }
}
@Action({
  name: "load-cards-action",
  description: "Loads the cards",
  effect: "read-only",
  timeout: hours(1),
  input: { pay: PayDto },
  output: listOf(CardDto),
})
export class LoadCardsAction {
  execute(): CardDto[] {
    return [{ card_token: "4242424242424242" }];
  }
}
@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "pay-account-action",
  description: "Pays from the account",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { account: AccountDto },
  output: PaidDto,
})
export class PayAccountAction {
  execute({ account }: { readonly account: Tracked<AccountDto> }): PaidDto {
    outside.push(`pay from ${account.accountId}`);
    return { chargeId: "p" };
  }
}
@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "pay-cards-action",
  description: "Pays with the cards",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { cards: listOf(CardDto) },
  output: PaidDto,
})
export class PayCardsAction {
  execute({ cards }: { readonly cards: readonly Tracked<CardDto>[] }): PaidDto {
    outside.push(...cards.map((card) => `pay with ${card.card_token}`));
    return { chargeId: "p" };
  }
}
@WorkflowStart({ name: "account-workflow-start", description: "Pay", input: PayDto })
export class AccountStart {}
@WorkflowFinish({ name: "account-workflow-finish", description: "Noted", output: PaidDto })
export class AccountFinish {}

/** Writes outside, whatever the way there. */
@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "note-action",
  description: "Notes the order",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { pay: PayDto },
  output: PaidDto,
})
export class NoteAction {
  execute({ pay }: { readonly pay: Tracked<PayDto> }): PaidDto {
    outside.push(`note ${pay.orderId}`);
    return { chargeId: `n-${pay.orderId}` };
  }
}

@Workflow({
  ...common,
  name: "account-workflow",
  flow: [
    onStart(AccountStart)
      .toAction(LoadAccountAction)
      .toAction(PayAccountAction)
      .toFinish(AccountFinish),
  ],
})
export class AccountWorkflow {}

@WorkflowStart({ name: "cards-workflow-start", description: "Pay", input: PayDto })
export class CardsStart {}
@WorkflowFinish({ name: "cards-workflow-finish", description: "Noted", output: PaidDto })
export class CardsFinish {}
@Workflow({
  ...common,
  name: "cards-workflow",
  flow: [
    onStart(CardsStart).toAction(LoadCardsAction).toAction(PayCardsAction).toFinish(CardsFinish),
  ],
})
export class CardsWorkflow {}

/** Reads and gives nothing: it only lets the run go on. */
@Action({
  name: "access-action",
  description: "Stops who may not pay",
  effect: "read-only",
  timeout: hours(1),
  input: { pay: PayDto },
})
export class AccessAction {
  execute(): void {
    // everybody may
  }
}

@WorkflowStart({ name: "access-workflow-start", description: "Pay", input: PayDto })
export class AccessStart {}
@WorkflowFinish({ name: "access-workflow-finish", description: "Noted", output: PaidDto })
export class AccessFinish {}
@Workflow({
  ...common,
  name: "access-workflow",
  flow: [onStart(AccessStart).toAction(AccessAction).toAction(NoteAction).toFinish(AccessFinish)],
})
export class AccessWorkflow {}

@InputGuardrail({
  name: "polite-guardrail",
  description: "Lets the polite in",
  refusal: "No.",
  timeout: hours(1),
})
export class PoliteGuardrail {
  check(): GuardrailVerdict {
    return GuardrailVerdict.passed();
  }
}

@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Tool({
  name: "file-tool",
  description: "Files the order",
  effect: "at-least-once",
  reason: "a test double",
  input: PayDto,
  output: PaidDto,
})
export class FileTool {
  execute({ orderId }: PayDto): PaidDto {
    outside.push(`file ${orderId}`);
    return { chargeId: orderId };
  }
}
@Tool({
  name: "peek-tool",
  description: "Looks the order up",
  effect: "read-only",
  input: PayDto,
  output: PaidDto,
})
export class PeekTool {
  execute({ orderId }: PayDto): PaidDto {
    return { chargeId: orderId };
  }
}

@Agent({
  name: "clerk-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/clerk",
  tools: [FileTool, PeekTool],
  guardrails: [PoliteGuardrail],
  input: { pay: PayDto },
  output: PaidDto,
})
export class ClerkAgent {}

@WorkflowStart({ name: "guarded-workflow-start", description: "Pay", input: PayDto })
export class GuardedStart {}
@WorkflowFinish({ name: "guarded-workflow-finish", description: "Noted", output: PaidDto })
export class GuardedFinish {}
@Workflow({
  ...common,
  name: "guarded-workflow",
  defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 5 } },
  flow: [onStart(GuardedStart).toAgent(ClerkAgent).toAction(ShipAction).toFinish(GuardedFinish)],
})
export class GuardedWorkflow {}

@WorkflowFinish({ name: "routed-workflow-finish", description: "Noted", output: PaidDto })
export class RoutedFinish {}
@WorkflowFinish({ name: "routed-away-workflow-finish", description: "Not noted", output: PayDto })
export class RoutedAwayFinish {}
@Router({
  name: "plan-router",
  description: "Notes what is paid for",
  decidedBy: DecidedBy.Code,
  input: { pay: PayDto },
  timeout: hours(1),
  routes: [NoteAction, RoutedAwayFinish],
})
export class PlanRouter {
  route(): unknown {
    return NoteAction;
  }
}
@WorkflowStart({ name: "routed-workflow-start", description: "Pay", input: PayDto })
export class RoutedStart {}
@Workflow({
  ...common,
  name: "routed-workflow",
  flow: [
    onStart(RoutedStart)
      .toRouter(PlanRouter)
      .onRoute(toAction(NoteAction).toFinish(RoutedFinish))
      .onRoute(toFinish(RoutedAwayFinish)),
  ],
})
export class RoutedWorkflow {}

@WorkflowStart({ name: "till-workflow-start", description: "Pay", input: PayDto })
export class TillStart {}
@WorkflowFinish({ name: "till-workflow-finish", description: "Paid", output: PaidDto })
export class TillFinish {}
/** The child: holds, charges, ships; a shipment that fails undoes the hold. */
@Workflow({
  ...common,
  name: "till-workflow",
  flow: [
    onStart(TillStart)
      .toAction(HoldAction)
      .toAction(ChargeAction)
      .toAction(ShipAction)
      .toFinish(TillFinish),
  ],
})
export class TillWorkflow {}

@WorkflowStart({ name: "shop-workflow-start", description: "Pay", input: PayDto })
export class ShopStart {}
@WorkflowFinish({ name: "shop-workflow-finish", description: "Paid", output: PaidDto })
export class ShopFinish {}
@WorkflowFinish({ name: "shop-failed-workflow-finish", description: "Noted", output: PaidDto })
export class ShopFailedFinish {}
@Workflow({
  ...common,
  name: "shop-workflow",
  flow: [
    onStart(ShopStart)
      .toWorkflow(TillWorkflow)
      .onError(StepError.Child, toAction(NoteAction).toFinish(ShopFailedFinish))
      .toFinish(ShopFinish),
  ],
})
export class ShopWorkflow {}

/** What the other system says: `undefined` while it gives no answer at all. */
export const notices = { answer: undefined as string | undefined };
const answered = (): Promise<{ id: string }> =>
  notices.answer === undefined
    ? Promise.reject(new Error("the line is dead"))
    : Promise.resolve({ id: notices.answer });
/** Calls another system, whose answer may never come: the call is then of unknown outcome. */
@Action({
  name: "notice-action",
  description: "Tells the bank",
  effect: "idempotent",
  timeout: hours(1),
  input: { pay: PayDto },
  output: PaidDto,
  deps: [Idempotency],
})
export class NoticeAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<PaidDto> {
    const { result } = await this.idempotency.sendOnce({
      name: "notice",
      target: "bank",
      operation: "tell",
      request: {},
      send: answered,
      timeout: minutes(2),
      ttl: hours(48),
      onUnknown: "fail",
      recovery: OutboundRecovery.permanentLookup(async () =>
        Reconciliation.completed(await answered()),
      ),
    });
    return { chargeId: result.id };
  }
}
@WorkflowStart({ name: "notice-workflow-start", description: "Pay", input: PayDto })
export class NoticeStart {}
@WorkflowFinish({ name: "notice-workflow-finish", description: "Told", output: PaidDto })
export class NoticeFinish {}
@WorkflowFinish({ name: "notice-failed-workflow-finish", description: "Noted", output: PaidDto })
export class NoticeFailedFinish {}
@Workflow({
  ...common,
  name: "notice-workflow",
  flow: [
    onStart(NoticeStart)
      .toAction(NoticeAction)
      .onError(StepError, toAction(NoteAction).toFinish(NoticeFailedFinish))
      .toFinish(NoticeFinish),
  ],
})
export class NoticeWorkflow {}

@Application({
  name: "fork-live-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  retention: { executionRecords: hours(24) },
  executionContext: LiveExecutionContext,
  workflows: [
    AccessWorkflow,
    AccountWorkflow,
    CardsWorkflow,
    GuardedWorkflow,
    NoticeWorkflow,
    RoutedWorkflow,
    ShopWorkflow,
  ],
  budgets: TEST_BUDGETS,
})
export class LiveApplication {}
