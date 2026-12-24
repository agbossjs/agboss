import { beforeEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import {
  InjectionToken,
  provide,
  type Class,
  type Provider,
} from "../../src/components/injection.js";
import {
  Action,
  Agent,
  GuardrailVerdict,
  Injectable,
  inline,
  InputGuardrail,
  Port,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type GuardrailHandler,
} from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { DATABASE_SETTINGS } from "../../src/storage/settings.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { proofs } from "../../src/testing/workflow-proofs.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { OrderDto } from "./chaos/fixtures/chaos-shop.application.js";

/**
 * #1625 (review of #1810, D2 to D4): what a workflow reaches is told by everything its container creates — its agents'
 * guardrails too, not its steps alone — and by the class a port is served by.
 */

const checked: unknown[] = [];

beforeEach(() => {
  checked.length = 0;
});

@Port({ effect: "reads" })
abstract class AskPort {
  abstract ask(): unknown;
}

@WorkflowStart({ name: "answer-workflow-start", description: "An order", input: OrderDto })
class AnswerStart {}
@WorkflowFinish({ name: "answered-workflow-finish", description: "Answered", output: OrderDto })
class AnsweredFinish {}

type Flow = Parameters<typeof Workflow>[0]["flow"];

/** An application of one workflow of `flow`, its providers and the workflow's `own`. */
function applicationOf(
  flow: Flow,
  { providers = [], own = [] }: Partial<Record<"providers" | "own", readonly Provider[]>>,
): { readonly app: Class; readonly workflow: Class } {
  @Workflow({
    name: "answer-workflow",
    version: "1.0.0",
    defaults: { models: { maxTokens: 1000 } },
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    providers: [...own],
    flow,
  })
  class AnswerWorkflow {}
  @Application({
    name: "answer-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [AnswerWorkflow],
    budgets: TEST_BUDGETS,
    providers: [...providers],
  })
  class AnswerApplication {}
  return { app: AnswerApplication, workflow: AnswerWorkflow };
}

/** An application of one agent whose guardrail injects `dep` and asks it. */
function guardedBy(
  dep: Class<{ ask(): unknown }>,
  providers: readonly Provider[] = [],
): ReturnType<typeof applicationOf> {
  @InputGuardrail({
    name: "words-guardrail",
    description: "Blocks what a list says",
    refusal: "No.",
    timeout: seconds(5),
    deps: [dep],
  })
  class WordsGuardrail implements GuardrailHandler {
    constructor(private readonly words: { ask(): unknown }) {}
    check(): GuardrailVerdict {
      checked.push(this.words.ask());
      return GuardrailVerdict.passed();
    }
  }
  @Agent({
    name: "answer-agent",
    description: "Answers",
    model: "test/model",
    prompt: inline("Answer the order."),
    input: { order: OrderDto },
    output: OrderDto,
    guardrails: [WordsGuardrail],
  })
  class AnswerAgent {}
  return applicationOf([onStart(AnswerStart).toAgent(AnswerAgent).toFinish(AnsweredFinish)], {
    providers,
  });
}

describe("what a workflow's guardrail injects (D2)", () => {
  it("a connection a listed store uses too, by its port, stays: the check is no failure of the project", async () => {
    @Injectable({ injectAs: AskPort, effect: "reads" })
    class SharedConnection extends AskPort {
      ask(): unknown {
        return "forbidden words";
      }
    }
    @Injectable({ deps: [SharedConnection] })
    class ConnectedLedger extends InMemoryCostLedgerRepository {}
    const { app, workflow } = guardedBy(AskPort, [SharedConnection, ConnectedLedger]);

    const { violations } = await proofs.fuzzWorkflow(app, workflow, 3);

    expect(violations).toEqual([]);
    expect(checked).toContain("forbidden words");
  });

  it("a repository on the framework's connection reads the database in memory", async () => {
    @Injectable({ deps: [SqliteConnection], effect: "reads" })
    class WordsRepository {
      constructor(private readonly connection: SqliteConnection) {
        connection.ensureSchema("own-words", "CREATE TABLE IF NOT EXISTS own_words (word TEXT)");
      }
      ask(): unknown {
        return this.connection.database.prepare("SELECT count(*) AS words FROM own_words").get();
      }
    }
    const { app, workflow } = guardedBy(WordsRepository);

    const { violations } = await proofs.fuzzWorkflow(app, workflow, 3);

    expect(violations).toEqual([]);
    expect(checked).toContainEqual({ words: 0 });
  });
});

describe("the connection of a store package behind a port (D3)", () => {
  it("is refused by the names of the component and of the class that serves the port", async () => {
    @Injectable({ deps: [DATABASE_SETTINGS], injectAs: AskPort, effect: "reads" })
    class WarehouseConnection extends AskPort {
      ask(): unknown {
        return checked.push("asked");
      }
    }
    const { app, workflow } = guardedBy(AskPort, [WarehouseConnection]);

    for (const run of [proofs.fuzzWorkflow, proofs.verifyWorkflowRecovery])
      await expect(run(app, workflow, 1)).rejects.toThrow(
        /WordsGuardrail works on WarehouseConnection/u,
      );
    expect(checked).toEqual([]);
  });
});

describe("a store behind a token in the workflow's own providers (D4)", () => {
  it("is refused by name where a component reads it, as in the application's", async () => {
    class ReportLedger extends InMemoryCostLedgerRepository {}
    const REPORT = new InjectionToken<ReportLedger>("REPORT_LEDGER", { effect: "reads" });
    @Action({
      name: "report-order-action",
      description: "Reports",
      input: { order: OrderDto },
      output: OrderDto,
      timeout: seconds(10),
      effect: "read-only",
      deps: [REPORT],
    })
    class ReportOrderAction {
      constructor(readonly ledger: ReportLedger) {}
      execute(input: { readonly order: OrderDto }): OrderDto {
        return input.order;
      }
    }
    const flow = [onStart(AnswerStart).toAction(ReportOrderAction).toFinish(AnsweredFinish)];
    const { app, workflow } = applicationOf(flow, {
      own: [provide(REPORT, new ReportLedger())],
    });

    for (const run of [proofs.fuzzWorkflow, proofs.verifyWorkflowRecovery])
      await expect(run(app, workflow, 1)).rejects.toThrow(
        /ReportOrderAction injects REPORT_LEDGER.*CostLedgerRepository/su,
      );
  });
});
