/**
 * #1459 AC4 on the application's own path (`testWith`, the step runner — the path production runs):
 * an `idempotent` action that calls a `writes-db` service outside `runOnce` fails its step, the
 * service never runs, the error names the action and the service; the same writes inside `runOnce`
 * pass, and the action declared `at-least-once` is not wrapped.
 */
import { describe, expect, it } from "vitest";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Idempotency,
  InMemoryFencedEffectRepository,
  Injectable,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { testWith } from "../../src/testing/index.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { seconds } from "../../src/units/index.js";

const ledgerCalls: string[] = [];

@Injectable({ effect: "writes-db" })
class AppLedger {
  write(id: string): string {
    ledgerCalls.push(id);
    return id;
  }
}

@Action({
  timeout: seconds(30),
  name: "guarded-write-action",
  description: "Writes the ledger, inside or outside runOnce by its text",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [Idempotency, AppLedger],
})
class GuardedWriteAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly ledger: AppLedger,
  ) {}

  async execute(input: {
    readonly message: { readonly text: string };
  }): Promise<WorkflowFinishTextDto> {
    if (input.message.text === "inside")
      await this.idempotency.runOnce({
        name: "ledger",
        ttl: hours(1),
        execute: () => this.ledger.write("inside"),
      });
    else this.ledger.write("outside");
    return { text: "done" };
  }
}

@Action({
  timeout: seconds(30),
  name: "free-write-action",
  description: "Writes the ledger and says a repeat is acceptable",
  effect: "at-least-once",
  reason: "a duplicate ledger row is acceptable",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [AppLedger],
})
class FreeWriteAction {
  constructor(private readonly ledger: AppLedger) {}

  execute(): WorkflowFinishTextDto {
    this.ledger.write("free");
    return { text: "done" };
  }
}

@WorkflowStart({ name: "guarded-workflow-start", description: "x", input: WorkflowStartTextDto })
class GuardedStart {}

@WorkflowStart({ name: "free-workflow-start", description: "x", input: WorkflowStartTextDto })
class FreeStart {}

@WorkflowFinish({
  name: "guarded-workflow-finish",
  description: "x",
  output: WorkflowFinishTextDto,
})
class GuardedFinish {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "guarded-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [
    onStart(GuardedStart).toAction(GuardedWriteAction).toFinish(GuardedFinish),
    onStart(FreeStart).toAction(FreeWriteAction).toFinish(GuardedFinish),
  ],
})
class GuardedWorkflow {}

@Application({
  name: "effect-guard-application",
  version: "1.0.0",
  workflows: [GuardedWorkflow],
  providers: [InMemoryFencedEffectRepository],
  services: [AppLedger],
  budgets: TEST_BUDGETS,
})
class EffectGuardApplication {}

const test = testWith(EffectGuardApplication);

describe("#1459 AC4: the guard on the application's own path", () => {
  test("a write moved out of runOnce fails the step before the service runs", async ({ app }) => {
    ledgerCalls.length = 0;

    await expect(app.execute(GuardedStart, { text: "outside" } as never)).rejects.toThrow(
      /guarded-write-action called AppLedger \(writes-db\) in its own body/,
    );
    expect(ledgerCalls).toEqual([]);
  });

  test("the same write inside runOnce passes", async ({ app }) => {
    ledgerCalls.length = 0;

    const result = await app.execute(GuardedStart, { text: "inside" } as never);

    expect(result.output).toEqual({ text: "done" });
    expect(ledgerCalls).toEqual(["inside"]);
  });

  test("the same action declared at-least-once passes", async ({ app }) => {
    ledgerCalls.length = 0;

    await app.execute(FreeStart, { text: "x" } as never);

    expect(ledgerCalls).toEqual(["free"]);
  });
});
