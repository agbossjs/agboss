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
import { Clock } from "../../src/infrastructure/clock.js";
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

describe("detachedPartsOf non-store contracts, value tokens, and ProofSqliteConnection errors", () => {
  it("allows a custom subclass of a non-store infrastructure contract", async () => {
    @Injectable({ effect: "reads" })
    class CustomClock extends Clock {
      now(): Date {
        return new Date(0);
      }
      sleep(): Promise<void> {
        return Promise.resolve();
      }
      ask(): unknown {
        return "custom-clock";
      }
    }
    const { app, workflow } = guardedBy(CustomClock, [CustomClock]);
    const { violations } = await proofs.fuzzWorkflow(app, workflow, 1);
    expect(violations).toEqual([]);
    expect(checked).toContain("custom-clock");
  });

  it("handles a value InjectionToken dependency without adding undefined to the closure", async () => {
    const LABEL = new InjectionToken<string>("LABEL", { effect: "reads" });
    @Action({
      name: "label-order-action",
      description: "Reads a token value",
      input: { order: OrderDto },
      output: OrderDto,
      timeout: seconds(10),
      effect: "read-only",
      deps: [LABEL],
    })
    class LabelOrderAction {
      constructor(readonly label: string) {}
      execute(input: { readonly order: OrderDto }): OrderDto {
        return input.order;
      }
    }
    const flow = [onStart(AnswerStart).toAction(LabelOrderAction).toFinish(AnsweredFinish)];
    const { app, workflow } = applicationOf(flow, {
      own: [provide(LABEL, "ok")],
    });
    const { violations } = await proofs.fuzzWorkflow(app, workflow, 1);
    expect(violations).toEqual([]);
  });

  it("ProofSqliteConnection appends the hint only for exact 'no such table: <name>' messages", async () => {
    @Injectable({ deps: [SqliteConnection], effect: "reads" })
    class ProbeRepository {
      constructor(private readonly connection: SqliteConnection) {}
      ask(): unknown {
        const db = this.connection.database;
        const errors: string[] = [];
        try {
          db.prepare("SELECT * FROM missing_tbl").get();
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
        db.exec("CREATE TABLE trig_tbl (id INTEGER)");
        db.exec(
          "CREATE TRIGGER trig_prefix BEFORE INSERT ON trig_tbl WHEN NEW.id = 1 BEGIN SELECT RAISE(ABORT, 'prefix no such table: missing_tbl'); END;",
        );
        db.exec(
          "CREATE TRIGGER trig_suffix BEFORE INSERT ON trig_tbl WHEN NEW.id = 2 BEGIN SELECT RAISE(ABORT, 'no such table: missing_tbl extra'); END;",
        );
        for (const id of [1, 2]) {
          try {
            db.exec(`INSERT INTO trig_tbl (id) VALUES (${String(id)})`);
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
        return errors;
      }
    }
    const { app, workflow } = guardedBy(ProbeRepository);
    const { violations } = await proofs.fuzzWorkflow(app, workflow, 1);
    expect(violations).toEqual([]);
    const recorded = checked[0] as readonly string[];
    expect(recorded[0]).toContain("a proof with no test runs on an empty SQLite database");
    expect(recorded[1]).toBe("prefix no such table: missing_tbl");
    expect(recorded[2]).toBe("no such table: missing_tbl extra");
  });
});
