/**
 * #1609: a dry run writes no row to a store the application lists in `providers`, whichever way a component of its own
 * reaches that store: by its contract, by its own class, behind a token of the project's as a class or as an instance.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  Action,
  Application,
  Injectable,
  InjectionToken,
  provide,
  SimulationError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import type { Class, Provider } from "../../src/components/injection.js";
import { days, hours } from "../../src/units/index.js";
import { Text } from "../../src/dto/index.js";
import {
  ExecutionAuditLogRepository,
  type ExecutionAuditEventRecord,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import {
  IN_MEMORY_DATABASE,
  InMemoryDatabase,
} from "../../src/infrastructure/in-memory-database.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute, onStart } from "../helpers/flow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

class OrderDto {
  @Text({ prompt: "the order's id" })
  orderId!: string;
}

/** The rows a component of the application wrote to the listed store. */
const written: string[] = [];

@Injectable({ deps: [IN_MEMORY_DATABASE] })
class ListedAuditLog extends InMemoryExecutionAuditLogRepository {
  override save(record: ExecutionAuditEventRecord): Promise<void> {
    if (record.executionId === "of-a-component") written.push(record.executionId);
    return super.save(record);
  }
}

/** One whose class claims to read only: the dry run goes by its contract, not by the claim. */
@Injectable({ deps: [IN_MEMORY_DATABASE], effect: "reads" })
class ClaimingAuditLog extends ListedAuditLog {}

/** A store of a package: its class says nothing of the project, so nothing but its contract tells what it is. */
class PackagedAuditLog extends ListedAuditLog {}

const AUDIT_LOG = new InjectionToken<ExecutionAuditLogRepository>("the-audit-log");
/** A value that has methods says what they do (`[effect]`), so its token does. */
const WRITING_AUDIT_LOG = new InjectionToken<ExecutionAuditLogRepository>("the-writing-audit-log", {
  effect: "writes-db",
});
const packaged = new PackagedAuditLog(new InMemoryDatabase());

/** An application whose one step writes to the store it is given for `token`. */
function applicationOf(
  name: string,
  token: Class<ExecutionAuditLogRepository> | InjectionToken<ExecutionAuditLogRepository>,
  providers: readonly Provider[],
) {
  @WorkflowStart({ name: `${name}-workflow-start`, description: "An order", input: OrderDto })
  class Start {}
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: OrderDto })
  class Finish {}
  @Action({
    name: `${name}-action`,
    description: "Writes to the store it is given",
    effect: "at-least-once",
    reason: "a second row is harmless",
    timeout: hours(1),
    input: { order: OrderDto },
    output: OrderDto,
    deps: [token],
  })
  class WritingAction {
    constructor(private readonly log: ExecutionAuditLogRepository) {}
    async execute(input: { readonly order: OrderDto }): Promise<OrderDto> {
      await this.log.save(asFixture<ExecutionAuditEventRecord>({ executionId: "of-a-component" }));
      return { orderId: input.order.orderId };
    }
  }
  @Workflow({
    name: `${name}-workflow`,
    version: "1.0.0",
    historyTtl: Ttl.Forever,
    runTtl: days(7),
    flow: [onStart(Start).toAction(WritingAction).toFinish(Finish)],
  })
  class OneWorkflow {}
  @Application({
    name: `${name}-application`,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [OneWorkflow],
    providers: [...MODEL_PROVIDERS, ...providers],
    budgets: TEST_BUDGETS,
  })
  class OneApplication {}
  return { application: OneApplication, start: Start };
}

const WAYS = {
  contract: applicationOf("by-contract", ExecutionAuditLogRepository, [ListedAuditLog]),
  "own class": applicationOf("by-class", ListedAuditLog, [ListedAuditLog]),
  "own class, which claims to read only": applicationOf("by-claiming-class", ClaimingAuditLog, [
    ClaimingAuditLog,
  ]),
  "a token's class": applicationOf("by-token-class", AUDIT_LOG, [
    provide(AUDIT_LOG, ListedAuditLog),
  ]),
  "a token's instance": applicationOf("by-token-value", WRITING_AUDIT_LOG, [
    provide(WRITING_AUDIT_LOG, packaged),
  ]),
};

beforeEach(() => {
  written.length = 0;
});

describe("#1609 a dry run and the stores listed in providers", () => {
  it.each(Object.entries(WAYS))("reached by %s: nothing is written", async (_way, one) => {
    const environment = await TestEnvironment.of(one.application, { storage: "listed" });
    try {
      const { app } = await environment.newApp();
      // answered by the run's own store or simulated; a class that says nothing of its effect is refused
      const refused = await app
        .execute(one.start, { orderId: "7" } as never, { dryRun: true })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      if (refused !== undefined) expect(refused).toBeInstanceOf(SimulationError.Refused);
      expect(written).toEqual([]);

      // the same step outside a dry run does write: the comparison can see a write at all
      await execute(app, one.start, { orderId: "7" });
      expect(written).toEqual(["of-a-component"]);
    } finally {
      await environment.close();
    }
  });
});
