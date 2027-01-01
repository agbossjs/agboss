import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { createStartComponents } from "../../src/app/start-components.js";
import { describeServices } from "../../src/describe/describe-workflow.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Application,
  Clock,
  Injectable,
  InjectionToken,
  provide,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Provider,
} from "../../src/index.js";
import {
  CostLedgerRepository,
  InMemoryCostLedgerRepository,
} from "../../src/infrastructure/cost-ledger.repository.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";

/** A container outside an instance (`agboss check`, `rag index`) is built from what the workflow was assembled with. */

const ADDRESS = new InjectionToken<string>("ADDRESS");

/** What the last container gave the action. */
const seen: { address?: string; now?: Date; ledger?: unknown } = {};

@WorkflowStart({ name: "mail-workflow-start", description: "A text", input: WorkflowStartTextDto })
class MailStart {}

@WorkflowFinish({
  name: "mail-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class MailFinish {}

@Injectable({ deps: [ADDRESS, Clock, CostLedgerRepository], effect: "reads" })
class Mailbox {
  constructor(address: string, clock: Clock, ledger: CostLedgerRepository) {
    Object.assign(seen, { address, now: clock.now(), ledger });
  }
}

@Action({
  timeout: seconds(30),
  name: "mail-action",
  description: "Reads the mailbox",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [Mailbox],
})
class MailAction {
  constructor(readonly mailbox: Mailbox) {}

  execute(): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "read" });
  }
}

const workflowWith = (...providers: Provider[]) => {
  @Workflow({
    name: "mail-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(MailStart).toAction(MailAction).toFinish(MailFinish)],
    providers,
  })
  class MailWorkflow {}
  return MailWorkflow;
};

class ListedLedger extends InMemoryCostLedgerRepository {}

const applicationWith = (workflowProviders: Provider[], providers: Provider[]) => {
  @Application({
    name: "mail-application",
    version: "1.0.0",
    workflows: [workflowWith(...workflowProviders)],
    providers,
    budgets: TEST_BUDGETS,
  })
  class MailApplication {}
  return MailApplication;
};

async function built(workflowProviders: Provider[], providers: Provider[]) {
  const assembled = await applicationOf(applicationWith(workflowProviders, providers));
  for (const workflow of assembled.workflows) createStartComponents(workflow, describeServices);
  return seen;
}

describe("a workflow's container outside an application instance", () => {
  it("has what the application lists, wherever it is listed", async () => {
    expect((await built([], [provide(ADDRESS, "application"), Mailbox])).address).toBe(
      "application",
    );
    expect((await built([provide(ADDRESS, "workflow"), Mailbox], [])).address).toBe("workflow");
  });

  it("gives a component that reads Clock one that tells the time", async () => {
    expect((await built([], [provide(ADDRESS, "a")])).now).toBeInstanceOf(Date);
  });

  it("opens no store the application lists", async () => {
    const { ledger } = await built([], [provide(ADDRESS, "a"), ListedLedger]);

    expect(ledger).toBeInstanceOf(CostLedgerRepository);
    expect(ledger).not.toBeInstanceOf(ListedLedger);
  });
});
