/**
 * #1843 — an order paid at a gateway whose answer is lost, met by every kind of step: one with a side path for any
 * error, one with a route for exactly the unknown outcome, one that falls back to another gateway, one that swallows the
 * error, one that opted out, an undo, a child workflow and the branches of a launch. `paid` is what reached the gateways, `ran` what went on.
 */
import { expect, vi } from "vitest";
import {
  Action,
  Agent,
  Application,
  Idempotency,
  OutboundCallError,
  OutboundRecovery,
  Reconciliation,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  listOf,
  skip,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import type { OnUnknownOutcome } from "../../../src/app/outbound-call-types.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { byHand } from "../../helpers/by-hand.js";
import { onStart, toAction } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";

export const paid: string[] = [];
export const ran: string[] = [];
/** The charge ids the paying steps got back. */
export const receipts: unknown[] = [];
/** Whether the first gateway loses its answer, and what it says when it is asked. */
export const bank = {
  isLosing: true,
  asked: 0,
  verdict: (): Reconciliation<{ id: string }> => Reconciliation.unknown("the bank cannot say"),
};

export function resetBank(): void {
  paid.length = 0;
  ran.length = 0;
  receipts.length = 0;
  slow.isDeaf = false;
  slow.answer = byHand();
  bank.isLosing = true;
  bank.asked = 0;
  bank.verdict = () => Reconciliation.unknown("the bank cannot say");
}

const pay = (idempotency: Idempotency, target: string, onUnknown?: OnUnknownOutcome) =>
  idempotency.sendOnce({
    name: target,
    key: "order:42",
    target,
    request: { order: 42 },
    timeout: seconds(5),
    ttl: Ttl.Forever,
    ...(onUnknown === undefined ? {} : { onUnknown }),
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() => {
      bank.asked += 1;
      return Promise.resolve(bank.verdict());
    }),
    send: () => {
      paid.push(target);
      return target === "primary" && bank.isLosing
        ? Promise.reject(new Error("socket hang up"))
        : Promise.resolve({ id: `${target}-1` });
    },
  });

const base = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
} as const;

@Action({
  ...{ timeout: base.timeout, input: base.input, effect: "idempotent" },
  ...{ name: "primary-pay-action", description: "Pays", deps: [Idempotency] },
})
export class PrimaryPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    receipts.push((await pay(this.idempotency, "primary")).result);
  }
}

@Action({ ...base, name: "backup-pay-action", description: "Pays elsewhere", deps: [Idempotency] })
export class BackupPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "backup");
  }
}

@Action({ ...base, name: "fallback-pay-action", description: "Pays, or else", deps: [Idempotency] })
class FallbackPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    try {
      await pay(this.idempotency, "primary");
    } catch {
      await pay(this.idempotency, "backup");
    }
  }
}

@Action({ ...base, name: "silent-pay-action", description: "Pays, maybe", deps: [Idempotency] })
class SilentPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary")
      .catch(() => undefined);
  }
}

/** Asks the same call again in the step: its recovery is asked. */
@Action({ ...base, name: "again-pay-action", description: "Pays, asks again", deps: [Idempotency] })
class AgainPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary")
      .catch(() => undefined);
    receipts.push((await pay(this.idempotency, "primary")).result);
  }
}

@Action({ ...base, name: "opted-pay-action", description: "Pays, may fail", deps: [Idempotency] })
class OptedPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "primary", "fail");
  }
}

/** Pays at a gateway that can be asked nothing: it only replays its keys. */
@Action({ ...base, name: "replayed-pay-action", description: "Pays by key", deps: [Idempotency] })
class ReplayedPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await this.idempotency.sendOnce({
      ...{ name: "primary", key: "order:42", target: "primary", request: { order: 42 } },
      ...{ timeout: seconds(5), ttl: Ttl.Forever },
      recovery: OutboundRecovery.replayWithin(days(1)),
      send: (): Promise<{ id: string }> => {
        paid.push("primary");
        return Promise.reject(new Error("socket hang up"));
      },
    });
  }
}

@Action({ ...base, name: "next-action", description: "What follows a payment" })
class NextAction {
  execute(): Promise<void> {
    ran.push("next");
    return Promise.resolve();
  }
}

@Action({ ...base, name: "book-action", description: "Books", compensateWith: PrimaryPay })
class BookAction {
  execute(): Promise<void> {
    ran.push("booked");
    return Promise.resolve();
  }
}

@Action({ ...base, name: "refusing-action", description: "Fails after the booking" })
class RefusingAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("refused"));
  }
}

/** What the slow gateway's send does: whether it listens to the abort of its tool, and how it is answered at last. */
export const slow = { isDeaf: false, answer: byHand<{ id: string }>() };

@Tool({
  name: "slow-pay-tool",
  description: "Pays at a gateway slower than the tool may take",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  timeout: seconds(2),
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
  deps: [Idempotency],
})
export class SlowPayTool {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(input: WorkflowStartTextDto): Promise<WorkflowStartTextDto> {
    await this.idempotency.sendOnce({
      ...{ name: "slow", key: "order:42", target: "slow", request: { order: 42 } },
      ...{ timeout: seconds(20), ttl: Ttl.Forever },
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() => bank.verdict()),
      send: ({ signal }) => {
        paid.push("slow");
        if (!slow.isDeaf)
          signal.addEventListener("abort", () => {
            slow.answer.reject(new Error("aborted"));
          });
        return slow.answer.promise;
      },
    });
    return input;
  }
}

@Agent({
  name: "payer-agent",
  description: "Pays an order",
  prompt: inline("Pay the order."),
  model: "moonshotai/kimi-k2.6",
  tools: [SlowPayTool],
  input: { message: WorkflowStartTextDto },
  output: WorkflowStartTextDto,
})
export class PayerAgent {}

/** The slow payment as one item of a launch; the item "broken" fails at once. */
@Action({
  ...{ timeout: base.timeout, effect: base.effect, reason: base.reason },
  ...{ name: "item-pay-action", description: "Pays an item", deps: [Idempotency] },
  input: { item: WorkflowStartTextDto },
})
class ItemPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ item }: { readonly item: WorkflowStartTextDto }): Promise<void> {
    if (item.text === "broken") {
      await vi.waitFor(() => {
        expect(paid)
          .toEqual(["slow"]);
      });
      throw new Error("the item is broken");
    }
    if (item.text === "slow") {
      await this.idempotency.sendOnce({
        ...{ name: "slow", key: "order:42", target: "slow", request: { order: 42 } },
        ...{ timeout: seconds(5), ttl: Ttl.Forever },
        recovery: OutboundRecovery.permanentLookup<{ id: string }>(() => bank.verdict()),
        send: ({ signal }) => {
          signal.addEventListener("abort", () => {
            slow.answer.reject(new Error("aborted"));
          });
          paid.push("slow");
          return slow.answer.promise;
        },
      });
      return;
    }
    await pay(this.idempotency, "primary");
  }
}

const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
} as const;

/** A workflow of one paying step and what follows it; an error of class `caught` goes to the backup. */
function payingWorkflow(name: string, action: Class, caught: Class<Error> = Error) {
  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: name,
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: name,
    output: WorkflowStartTextDto,
  })
  class Finish {}
  @Workflow({
    ...settings,
    name: `${name}-workflow`,
    flow: [
      onStart(Start)
        .toAction(action)
        .onError(caught, toAction(BackupPay)
          .toFinish(Finish))
        .toAction(NextAction)
        .toFinish(Finish),
    ],
  })
  class PayingWorkflow {}
  return { start: Start, workflow: PayingWorkflow };
}

export const side = payingWorkflow("side", PrimaryPay);
export const family = payingWorkflow("family", PrimaryPay, OutboundCallError);
export const targeted = payingWorkflow("targeted", PrimaryPay, OutboundCallError.Unreconciled);
export const fallback = payingWorkflow("fallback", FallbackPay);
export const silent = payingWorkflow("silent", SilentPay);
export const again = payingWorkflow("again", AgainPay);
export const replaying = payingWorkflow("replaying", ReplayedPay);
export const opted = payingWorkflow("opted", OptedPay);

@WorkflowStart({ name: "undo-workflow-start", description: "undo", input: WorkflowStartTextDto })
export class UndoStart {}
@WorkflowFinish({ name: "undo-workflow-finish", description: "undo", output: WorkflowStartTextDto })
class UndoFinish {}
@Workflow({
  ...settings,
  name: "undo-workflow",
  flow: [onStart(UndoStart)
    .toAction(BookAction)
    .toAction(RefusingAction)
    .toFinish(UndoFinish)],
})
class UndoWorkflow {}

@WorkflowStart({ name: "parent-workflow-start", description: "p", input: WorkflowStartTextDto })
export class ParentStart {}
@WorkflowFinish({ name: "parent-workflow-finish", description: "p", output: WorkflowStartTextDto })
class ParentFinish {}
@Workflow({
  ...settings,
  name: "parent-workflow",
  flow: [
    onStart(ParentStart)
      .toWorkflow(side.workflow)
      .onError(Error, toAction(BackupPay)
        .toFinish(ParentFinish))
      .toFinish(ParentFinish),
  ],
})
class ParentWorkflow {}

const ofItems = { ...base, input: { items: listOf(WorkflowStartTextDto) } } as const;

@Action({ ...ofItems, name: "items-backup-action", description: "Pays elsewhere", deps: [Idempotency] })
class ItemsBackup extends BackupPay {}

@Action({ ...ofItems, name: "items-next-action", description: "What follows the launch" })
class ItemsNext extends NextAction {}

/** A launch over the items: its join has a route for an error of `caught`; `dropped`, a branch skips that error. */
function launchWorkflow(
  name: string,
  { caught, dropped }: { readonly caught: Class<Error>; readonly dropped?: Class<Error> },
) {
  @WorkflowStart({
    ...{ name: `${name}-workflow-start`, description: name },
    input: listOf(WorkflowStartTextDto),
  })
  class Start {}
  @WorkflowFinish({
    ...{ name: `${name}-workflow-finish`, description: name },
    output: listOf(WorkflowStartTextDto),
  })
  class Finish {}
  const branch =
    dropped === undefined ? toAction(ItemPay) : toAction(ItemPay)
      .onError(dropped, skip());
  @Workflow({
    ...settings,
    name: `${name}-workflow`,
    flow: [
      onStart(Start)
        .forEachItem(branch, { takeFirst: 4 })
        .join()
        .onError(caught, toAction(ItemsBackup)
          .toFinish(Finish))
        .toAction(ItemsNext)
        .toFinish(Finish),
    ],
  })
  class LaunchWorkflow {}
  return { start: Start, workflow: LaunchWorkflow };
}

export const launch = launchWorkflow("launch", { caught: Error });
export const skipping = launchWorkflow("skipping", { caught: Error, dropped: Error });
export const targetedLaunch = launchWorkflow("targeted-launch", {
  caught: OutboundCallError.Unreconciled,
});
export const targetedSkip = launchWorkflow("targeted-skip", {
  ...{ caught: Error, dropped: OutboundCallError.Unreconciled },
});

@WorkflowStart({ name: "agent-workflow-start", description: "a", input: WorkflowStartTextDto })
export class AgentStart {}
@WorkflowFinish({ name: "agent-workflow-finish", description: "a", output: WorkflowStartTextDto })
class AgentFinish {}
@Workflow({
  ...settings,
  name: "agent-workflow",
  flow: [onStart(AgentStart)
    .toAgent(PayerAgent)
    .toFinish(AgentFinish)],
})
class AgentWorkflow {}

@Application({
  name: "unknown-call-application",
  version: "1.0.0",
  workflows: [
    side.workflow,
    family.workflow,
    targeted.workflow,
    fallback.workflow,
    silent.workflow,
    again.workflow,
    opted.workflow,
    replaying.workflow,
    launch.workflow,
    skipping.workflow,
    targetedLaunch.workflow,
    targetedSkip.workflow,
    UndoWorkflow,
    ParentWorkflow,
    AgentWorkflow,
  ],
  modelProvider: TestModelProvider,
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  // the status history of a thread is read after its execution ended
  retention: { executionRecords: hours(24) },
})
export class UnknownCallApplication {}
