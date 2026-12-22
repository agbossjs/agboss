import { Integer, Text } from "../../../src/dto/index.js";
import { currentDryRunScope } from "../../../src/app/dry-run-scope.js";
import { CostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record-contract.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { FileRepository, InlineFileRepository } from "../../../src/infrastructure/file.repository.js";
import { OutboundCallRepository } from "../../../src/infrastructure/outbound-call.repository.js";
import { PausedExecutionRepository as PauseRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { RateLimitRepository } from "../../../src/infrastructure/rate-limit.repository.js";
import { FileRedactor } from "../../../src/files/file-redactor.js";
import { FileTranscriber } from "../../../src/files/file-transcriber.js";
import {
  Action,
  AllowAmbientEffects,
  Idempotency,
  Injectable,
  InjectionToken,
  provide,
  OutboundRecovery,
  PiiKind,
  PiiPolicy,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { Application } from "../../../src/application/application.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { MODEL_PROVIDERS } from "../../judges/fixtures/judged.workflow.js";

/**
 * #1620 — the effects of a dry run, each behind a counter that says how many times the live thing ran:
 * a `"reads"` lookup, a `"writes-external"` mailer and a provider; every write action is one workflow.
 */

export const live = {
  lookups: 0,
  mails: 0,
  ledger: 0,
  provider: 0,
  fences: 0,
  ambient: 0,
  simulated: 0,
  plain: 0,
  /** What the dry run answered for the stores a probe asked about, by contract name. */
  probe: {} as Record<string, unknown>,
};

export function resetLive(): void {
  for (const key of Object.keys(live) as Exclude<keyof typeof live, "probe">[]) live[key] = 0;
  live.probe = {};
}

interface SendRequest {
  orderId: string;
  email: string;
}

/** A receipt as plain JSON: what an `Idempotency` result is. */
interface Receipt { receiptId: string; amount: number }

export class OrderDto {
  @Text({ prompt: "the order's id" })
  orderId!: string;
}

export class ReceiptDto {
  @Text({ prompt: "the receipt's id" })
  receiptId!: string;

  @Integer({ prompt: "the amount" })
  amount!: number;
}

@PiiPolicy({
  name: "email-pii-policy",
  description: "Hides e-mail addresses in what is stored and reported",
  rules: [PiiKind.Email.mask()],
})
export class EmailPiiPolicy {}

@Injectable({ effect: "reads" })
export class OrderLookup {
  find(orderId: string): number {
    live.lookups += 1;
    return orderId.length;
  }
}

/** A project service that says nothing of its effect (`[effect.service-undeclared]` would refuse it). */
@Injectable()
export class PlainService {
  poke(): void {
    live.plain += 1;
  }
}

@Injectable({ effect: "writes-external" })
export class Mailer {
  send(): void {
    live.mails += 1;
  }
}

/** The write of one order through `runOnce`, after a live lookup; `simulate` is the dry run's answer when it is set. */
@Action({
  name: "run-once-action",
  description: "Books an order once",
  effect: "idempotent",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Idempotency, OrderLookup],
})
export class RunOnceAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly lookup: OrderLookup,
  ) {}

  async execute(input: { readonly order: Tracked<OrderDto> }): Promise<ReceiptDto> {
    const amount = this.lookup.find(input.order.orderId);
    const { result } = await this.idempotency.runOnce<Receipt, { amount: number }>({
      name: "book",
      key: `order:${input.order.orderId}`,
      fingerprint: { amount },
      ttl: hours(24),
      execute: () => {
        live.ledger += 1;
        return { receiptId: `live-${input.order.orderId}`, amount };
      },
      simulate: () => ({ receiptId: `simulated-${input.order.orderId}`, amount }),
    });
    return result;
  }
}

/** The same order booked twice under one key in one run. */
@Action({
  name: "twice-action",
  description: "Books an order twice",
  effect: "idempotent",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Idempotency],
})
export class TwiceAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: Tracked<OrderDto> }): Promise<ReceiptDto> {
    const book = () =>
      this.idempotency.runOnce<Receipt, { amount: number }>({
        name: "book",
        key: `order:${input.order.orderId}`,
        fingerprint: { amount: 1 },
        ttl: hours(24),
        execute: () => {
          live.ledger += 1;
          return { receiptId: `live-${input.order.orderId}`, amount: 1 };
        },
        simulate: () => ({ receiptId: `simulated-${input.order.orderId}`, amount: 1 }),
      });
    await book();
    return (await book()).result;
  }
}

@Action({
  name: "send-once-action",
  description: "Charges through the provider once",
  effect: "idempotent",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Idempotency],
})
export class SendOnceAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: Tracked<OrderDto> }): Promise<ReceiptDto> {
    const { result } = await this.idempotency.sendOnce<SendRequest, Receipt>({
      name: "charge",
      key: `order:${input.order.orderId}`,
      target: "payments",
      operation: "charge",
      request: { orderId: input.order.orderId, email: "jane.doe@example.com" },
      timeout: minutes(2),
      ttl: hours(48),
      send: () => {
        live.provider += 1;
        return { receiptId: "live", amount: 5 };
      },
      recovery: OutboundRecovery.permanentLookup(() => Promise.reject(new Error("no lookup"))),
    });
    return result;
  }
}

@Action({
  name: "fenced-action",
  description: "A fenced write, no simulate",
  effect: "idempotent",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Idempotency],
})
export class FencedAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(): Promise<ReceiptDto> {
    await this.idempotency.fenced("upsert", () => {
      live.fences += 1;
    });
    return { receiptId: "live", amount: 1 };
  }
}

@Action({
  name: "at-least-once-action",
  description: "Mails the customer: a repeat is accepted",
  effect: "at-least-once",
  reason: "a second mail is harmless",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Mailer, OrderLookup],
})
export class AtLeastOnceAction {
  constructor(
    private readonly mailer: Mailer,
    private readonly lookup: OrderLookup,
  ) {}

  execute(input: { readonly order: Tracked<OrderDto> }): ReceiptDto {
    this.lookup.find(input.order.orderId);
    this.mailer.send();
    return { receiptId: "live", amount: 1 };
  }
}

@AllowAmbientEffects({ reason: "posts to a webhook through fetch" })
@Action({
  name: "ambient-action",
  description: "Writes where nothing sees it",
  effect: "at-least-once",
  reason: "a repeat is accepted",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
})
export class AmbientAction {
  execute(): ReceiptDto {
    live.ambient += 1;
    return { receiptId: "live", amount: 1 };
  }
}

@Action({
  name: "own-simulate-action",
  description: "Answers a dry run itself, after a live lookup",
  effect: "at-least-once",
  reason: "a repeat is accepted",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Mailer, OrderLookup],
})
export class OwnSimulateAction {
  constructor(
    private readonly mailer: Mailer,
    private readonly lookup: OrderLookup,
  ) {}

  execute(): ReceiptDto {
    this.mailer.send();
    return { receiptId: "live", amount: 1 };
  }

  simulate(input: { readonly order: Tracked<OrderDto> }): ReceiptDto {
    live.simulated += 1;
    return { receiptId: `own-${input.order.orderId}`, amount: this.lookup.find(input.order.orderId) };
  }
}

@Action({
  name: "bad-simulate-action",
  description: "Answers a dry run with a value its output refuses",
  effect: "at-least-once",
  reason: "a repeat is accepted",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
})
export class BadSimulateAction {
  execute(): ReceiptDto {
    return { receiptId: "live", amount: 1 };
  }

  simulate(): unknown {
    return { receiptId: 7 };
  }
}

@Action({
  name: "undeclared-action",
  description: "Calls a service that says nothing of its effect",
  effect: "at-least-once",
  reason: "a repeat is accepted",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [PlainService],
})
export class UndeclaredAction {
  constructor(private readonly plain: PlainService) {}

  execute(): ReceiptDto {
    this.plain.poke();
    return { receiptId: "live", amount: 1 };
  }
}

/** Asks the dry run in progress for the overlay of a few store contracts: what the host answers. */
@Action({
  name: "probe-action",
  description: "Reads what a dry run answers for each store",
  effect: "read-only",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
})
export class ProbeAction {
  execute(): ReceiptDto {
    const run = currentDryRunScope();
    const stub = {};
    const asked: readonly [string, Class][] = [
      ["ledger", CostLedgerRepository],
      ["rateLimit", RateLimitRepository],
      ["transcriber", FileTranscriber],
      ["redactor", FileRedactor],
      ["fenced", FencedEffectRepository],
      ["records", ExecutionRecordRepository],
      ["files", FileRepository],
    ];
    // the store of files is asked about once: with the inline store (no files kept) or with a real one
    const files = live.probe.inline === true ? new InlineFileRepository() : stub;
    for (const [name, contract] of asked)
      live.probe[name] = run?.overlay(contract, contract === FileRepository ? files : stub);
    live.probe.fencedAgain = run?.overlay(FencedEffectRepository, stub);
    live.probe.outbound = run?.overlay(OutboundCallRepository, stub);
    live.probe.fencedOverInline = run?.overlay(PauseRepository, new InlineFileRepository());
    return { receiptId: "probe", amount: 1 };
  }
}

/** The service provided under a token: the step lists the token, nothing of its class. */
export const PLAIN_TOKEN = new InjectionToken<PlainService>("plain-service");

@Action({
  name: "via-token-action",
  description: "Calls a service it reaches through a token",
  effect: "at-least-once",
  reason: "a repeat is accepted",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [PLAIN_TOKEN],
})
export class ViaTokenAction {
  constructor(private readonly plain: PlainService) {}

  execute(): ReceiptDto {
    this.plain.poke();
    return { receiptId: "live", amount: 1 };
  }
}

@Action({
  name: "read-action",
  description: "Looks an order up",
  effect: "read-only",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [OrderLookup],
})
export class ReadAction {
  constructor(private readonly lookup: OrderLookup) {}

  execute(input: { readonly order: Tracked<OrderDto> }): ReceiptDto {
    return { receiptId: "read", amount: this.lookup.find(input.order.orderId) };
  }
}

/** An empty class that is a component's own: a decorator records on it. */
const emptyClass = (label: string): new () => { readonly label: string } => {
  const made = class {
    readonly label = label;
  };
  return made;
};

/** One workflow per action: start → the action → finish, each with names of its own. */
function workflowOf(
  label: string,
  action: Class,
): { readonly start: Class; readonly workflow: Class } {
  const workflow = emptyClass(label);
  const start = emptyClass(label);
  const finish = emptyClass(label);
  WorkflowStart({ name: `${label}-workflow-start`, description: "An order", input: OrderDto })(
    start,
  );
  WorkflowFinish({
    name: `${label}-workflow-finish`,
    description: "The receipt",
    output: ReceiptDto,
  })(finish);
  const path = onStart(start)
    .toAction(action)
    .toFinish(finish);
  Workflow({
    name: `${label}-workflow`,
    version: "1.0.0",
    historyTtl: Ttl.Forever,
    runTtl: days(7),
    flow: [path],
    defaults: { actions: { timeout: hours(1) } },
    providers: [OrderLookup, Mailer, PlainService, provide(PLAIN_TOKEN, PlainService)],
  })(workflow);
  return { start, workflow };
}

const kebab = (text: string): string =>
  text.replace(/[A-Z]/g, (one) => `-${one.toLowerCase()}`);

const ACTIONS = {
  runOnce: RunOnceAction,
  twice: TwiceAction,
  sendOnce: SendOnceAction,
  fenced: FencedAction,
  atLeastOnce: AtLeastOnceAction,
  ambient: AmbientAction,
  ownSimulate: OwnSimulateAction,
  badSimulate: BadSimulateAction,
  read: ReadAction,
  undeclared: UndeclaredAction,
  probe: ProbeAction,
  viaToken: ViaTokenAction,
} as const;

export type DryKind = keyof typeof ACTIONS;

/** The workflows of the built set, in order. */
const workflowsOf = (set: Record<DryKind, { readonly workflow: Class }>): Class[] =>
  Object.values(set)
    .map((one) => one.workflow);

const built = Object.fromEntries(
  Object.entries(ACTIONS)
    .map(([kind, action]) => [kind, workflowOf(`dry-${kebab(kind)}`, action)]),
) as Record<DryKind, { readonly start: Class; readonly workflow: Class }>;

/** The start of each workflow. */
export const starts = Object.fromEntries(
  Object.entries(built)
    .map(([kind, one]) => [kind, one.start]),
) as Record<DryKind, Class>;

@Application({
  name: "dry-run-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: Object.values(built)
    .map((one) => one.workflow),
  providers: [...MODEL_PROVIDERS],
  budgets: TEST_BUDGETS,
  piiPolicies: [EmailPiiPolicy],
})
export class DryRunApplication {}

/** The same workflows with every store on SQLite (the test's file, `sqliteFilePerTest`). */
@Application({
  name: "dry-run-sqlite-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: workflowsOf(built),
  providers: [...MODEL_PROVIDERS],
  budgets: TEST_BUDGETS,
  piiPolicies: [EmailPiiPolicy],
})
export class DryRunSqliteApplication {}
