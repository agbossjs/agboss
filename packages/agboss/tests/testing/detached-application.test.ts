import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Application, type ApplicationOptions } from "../../src/application/application.js";
import { InjectionToken, provide, type Class, type Token } from "../../src/components/injection.js";
import {
  Action,
  DatabaseStorage,
  defineEnv,
  env,
  Idempotency,
  Injectable,
  ObjectStorage,
  Port,
  secret,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { Clock, SystemClock } from "../../src/infrastructure/clock.js";
import { Logger, SilentLogger } from "../../src/infrastructure/logger.js";
import { InlineFileRepository } from "../../src/infrastructure/file.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { DATABASE_SETTINGS } from "../../src/storage/settings.js";
import { LocalDiskDriver, SqliteDriver } from "../../src/storage/drivers.js";
import { proofs } from "../../src/testing/workflow-proofs.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import {
  OrderDto,
  OrderWorkflow,
  resetChaosBugs,
  resetChaosWorld,
} from "./chaos/fixtures/chaos-shop.application.js";

/**
 * #1625 (review of #1810, B1 and B3): a proof of a workflow with no test runs on stores of its own, whatever the
 * application lists. Nothing of a listed store is constructed: a constructor is where a database is opened.
 */

const made: string[] = [];
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agboss-detached-"));
  made.length = 0;
  resetChaosBugs();
  resetChaosWorld(() => undefined);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const applicationOf = (
  options: Partial<ApplicationOptions>,
  workflow: Class = OrderWorkflow,
): Class => {
  @Application({
    name: "listed-stores-application",
    version: "1.0.0",
    workflows: [workflow],
    budgets: TEST_BUDGETS,
    ...options,
  })
  class ListedStoresApplication {}
  return ListedStoresApplication;
};

const sqliteAt = (path: string): Class => {
  @DatabaseStorage({
    name: "listed-database-storage",
    driver: SqliteDriver({ path }),
    auditLogTtl: hours(24),
    ledgerEntriesTtl: hours(24),
    idempotencySecret: secret("DETACHED_TEST_SECRET_THAT_IS_NOT_SET"),
  })
  class ListedDatabaseStorage {}
  return ListedDatabaseStorage;
};

/** Both proofs held: with the seams of the order's workflow all verified. */
async function expectHeld(application: Class): Promise<void> {
  const fuzzed = await proofs.fuzzWorkflow(application, OrderWorkflow, 3);
  const recovered = await proofs.verifyWorkflowRecovery(application, OrderWorkflow, 3);

  expect(fuzzed.violations).toEqual([]);
  expect(recovered).toMatchObject([{ seams: 2, scenarios: 3, violations: [] }]);
}

describe("the proofs replace every store an application lists", () => {
  it("a SQLite file is never created, and the recovery holds as with no storage at all", async () => {
    await expectHeld(applicationOf({ storage: sqliteAt(join(dir, "production.sqlite")) }));

    expect(readdirSync(dir)).toEqual([]);
  });

  it("a :memory: database, which two instances do not share, gives no false violation", async () => {
    await expectHeld(applicationOf({ storage: sqliteAt(":memory:") }));
  });

  it("the object storage goes with the database", async () => {
    @ObjectStorage({
      name: "listed-object-storage",
      driver: LocalDiskDriver({ directory: join(dir, "objects") }),
    })
    class ListedObjectStorage {}

    await expectHeld(
      applicationOf({
        storage: { database: sqliteAt(join(dir, "db.sqlite")), objects: ListedObjectStorage },
      }),
    );

    expect(readdirSync(dir)).toEqual([]);
  });

  it("a project's own store in providers is not constructed, by class nor behind a token, nor what only it needs", async () => {
    @Injectable()
    class OwnConnection {
      constructor() {
        made.push("connection");
      }
    }
    @Injectable({ deps: [OwnConnection] })
    class OwnLedger extends InMemoryCostLedgerRepository {
      constructor() {
        super();
        made.push("ledger");
      }
    }
    @Injectable()
    class TokenLedger extends InMemoryCostLedgerRepository {
      constructor() {
        super();
        made.push("ledger behind a token");
      }
    }
    const LEDGER = new InjectionToken<TokenLedger>("OWN_LEDGER");

    await expectHeld(
      applicationOf({ providers: [OwnConnection, OwnLedger, provide(LEDGER, TokenLedger)] }),
    );

    expect(made).toEqual([]);
  });

  it("an ordinary service stays the application's own", async () => {
    @Injectable()
    class OwnService {
      constructor() {
        made.push("service");
      }
    }

    await expectHeld(applicationOf({ providers: [OwnService] }));

    expect(made).toContain("service");
  });

  it("the declared application itself is not changed: a test that asks for what it lists runs on it", async () => {
    const file = join(dir, "own.sqlite");
    const application = applicationOf({ storage: sqliteAt(file) });
    await proofs.fuzzWorkflow(application, OrderWorkflow, 3);
    expect(existsSync(file)).toBe(false);

    const { TestEnvironment } = await import("../../src/testing/environment.js");
    const { assembled } = await TestEnvironment.of(application, { storage: "listed" });

    expect(assembled.storage?.database).toBeDefined();
  });
});

/** A workflow of one action that has `deps` and calls none of them. */
function quietWorkflow(name: string, deps: readonly Class[]): Class {
  @Action({
    name: `${name}-action`,
    description: "Reads",
    input: { order: OrderDto },
    output: OrderDto,
    timeout: seconds(10),
    effect: deps.length === 0 ? "read-only" : "idempotent",
    deps: [...deps],
  })
  class QuietAction {
    execute(input: { readonly order: OrderDto }): OrderDto {
      return input.order;
    }
  }
  return workflowOf(name, QuietAction, deps);
}

/** A workflow of one action, `deps` of which are constructed for it; `providers` are the workflow's own. */
function workflowWith<TDep extends Token>(
  name: string,
  deps: readonly TDep[],
  run: (...given: never[]) => unknown,
  providers: readonly Class[] = deps.filter(
    (dep): dep is TDep & Class => typeof dep === "function",
  ),
): Class {
  @Action({
    name: `${name}-action`,
    description: "Does it",
    input: { order: OrderDto },
    output: OrderDto,
    timeout: seconds(10),
    effect: "idempotent",
    deps: [Idempotency, ...deps],
  })
  class OwnAction {
    readonly #given: readonly unknown[];
    constructor(
      private readonly idempotency: Idempotency,
      ...given: readonly unknown[]
    ) {
      this.#given = given;
    }
    async execute(input: { readonly order: OrderDto }): Promise<OrderDto> {
      await this.idempotency.runOnce({
        name: "write-row",
        ttl: hours(1),
        execute: () => {
          Reflect.apply(run, undefined, this.#given);
          return { done: true };
        },
      });
      return input.order;
    }
  }
  return workflowOf(name, OwnAction, providers);
}

function workflowOf(name: string, action: Class, deps: readonly Class[]): Class {
  @WorkflowStart({ name: `${name}-workflow-start`, description: "An order", input: OrderDto })
  class OwnStart {}
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: OrderDto })
  class OwnFinish {}
  @Workflow({
    version: "1.0.0",
    defaults: { models: { maxTokens: 1000 } },
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    name: `${name}-workflow`,
    providers: [...deps],
    flow: [onStart(OwnStart).toAction(action).toFinish(OwnFinish)],
  })
  class OwnWorkflow {}
  return OwnWorkflow;
}

describe("a project's own table on the framework's SQLite connection (R10)", () => {
  const rows: number[] = [];
  @Injectable({ deps: [SqliteConnection], effect: "writes-db" })
  class RowsRepository {
    constructor(private readonly connection: SqliteConnection) {
      connection.ensureSchema("own-rows", "CREATE TABLE IF NOT EXISTS own_rows (id INTEGER)");
    }
    add(): void {
      const transaction = this.connection.requireTransaction();
      transaction.prepare("INSERT INTO own_rows (id) VALUES (1)").run();
      rows.push(transaction.prepare("SELECT id FROM own_rows").all().length);
    }
  }

  it("is written in a database in memory that the two instances of a recovery share, new for each run; the file is never made", async () => {
    const workflow = workflowWith("row", [RowsRepository], (own: RowsRepository) => {
      own.add();
    });
    const application = applicationOf(
      { storage: sqliteAt(join(dir, "production.sqlite")) },
      workflow,
    );
    rows.length = 0;

    const fuzzed = await proofs.fuzzWorkflow(application, workflow, 3);
    const recovered = await proofs.verifyWorkflowRecovery(application, workflow, 3);

    expect(fuzzed.violations).toEqual([]);
    expect(recovered).toMatchObject([{ seams: 1, scenarios: 1, violations: [] }]);
    // the clean run and the scenario: one row each, the instance that took over replayed the effect
    expect(rows).toEqual([1, 1]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a table only a migration outside the application makes is named, with where it can be made", async () => {
    @Injectable({ deps: [SqliteConnection], effect: "writes-db" })
    class MigratedRepository {
      constructor(private readonly connection: SqliteConnection) {}
      add(): void {
        this.connection.requireTransaction().prepare("INSERT INTO migrated_rows VALUES (1)").run();
      }
    }
    const workflow = workflowWith("migrated", [MigratedRepository], (own: MigratedRepository) => {
      own.add();
    });

    await expect(
      proofs.verifyWorkflowRecovery(applicationOf({}, workflow), workflow, 3),
    ).rejects.toThrow(/no such table: migrated_rows .*ensureSchema/su);
  });
});

describe("a workflow and its seams", () => {
  it("one whose seam the run did not reach is a violation; one that has none, nothing to verify", async () => {
    @Injectable({ deps: [Idempotency] })
    class SeldomService {
      constructor(readonly idempotency: Idempotency) {}
    }
    const [seldom, never] = [[SeldomService], []].map((deps, at) =>
      quietWorkflow(`quiet-${String(at)}`, deps),
    ) as [Class, Class];
    const application = applicationOf({ workflows: [seldom, never] });

    const unreached = await proofs.verifyWorkflowRecovery(application, seldom, 1);
    const none = await proofs.verifyWorkflowRecovery(application, never, 1);

    expect(unreached).toMatchObject([{ violations: [{ code: "chaos.no-idempotency-seams" }] }]);
    expect(none).toMatchObject([{ seams: 0, violations: [], nothingToVerify: true }]);
  });
});

describe("a component on the connection of a store package (R10)", () => {
  @Injectable({ deps: [DATABASE_SETTINGS] })
  class WarehouseConnection {
    constructor() {
      made.push("connection");
    }
  }
  @Injectable({ deps: [WarehouseConnection] })
  class StockRepository {
    constructor(readonly connection: WarehouseConnection) {}
  }

  it("its workflow is refused, both named; another workflow of the application is proved and constructs neither", async () => {
    const stock = workflowWith("stock", [StockRepository], () => undefined);
    const application = applicationOf({ workflows: [OrderWorkflow, stock] });

    for (const run of [proofs.fuzzWorkflow, proofs.verifyWorkflowRecovery])
      await expect(run(application, stock, 1)).rejects.toThrow(
        /StockRepository .*WarehouseConnection/su,
      );
    await expectHeld(application);
    expect(made).toEqual([]);
  });
});

describe("infrastructure that is reached in another way than by its class (R13)", () => {
  @Port({ effect: "reads" })
  abstract class AskPort {
    abstract ask(): string;
  }
  @Injectable({ injectAs: AskPort, effect: "reads" })
  class SharedConnection extends AskPort {
    constructor() {
      super();
      made.push("connection");
    }
    ask(): string {
      return "answered";
    }
  }
  @Injectable({ deps: [SharedConnection] })
  class ConnectedLedger extends InMemoryCostLedgerRepository {}

  it("a connection a component injects by its port stays, though a listed store uses it too; with no such component it goes", async () => {
    const asked: string[] = [];
    const asks = workflowWith("asks", [AskPort], (port: AskPort) => asked.push(port.ask()), []);
    const application = applicationOf({
      workflows: [OrderWorkflow, asks],
      providers: [SharedConnection, ConnectedLedger],
    });

    await expectHeld(application);
    expect(made).toEqual([]);
    const recovered = await proofs.verifyWorkflowRecovery(application, asks, 3);

    expect(recovered).toMatchObject([{ seams: 1, violations: [] }]);
    expect(asked).toContain("answered");
  });

  it("a log and a clock behind a token of the project's own are no store: they stay", async () => {
    const LOG = new InjectionToken<Logger>("OWN_LOG", { effect: "reads" });
    const ZONE = new InjectionToken<Clock>("OWN_CLOCK", { effect: "reads" });
    const [log, clock] = [new SilentLogger(), new SystemClock()];
    const given: unknown[] = [];
    const workflow = workflowWith("timed", [LOG, ZONE], (...own: never[]) => given.push(...own));
    const application = applicationOf(
      { services: [provide(LOG, log), provide(ZONE, clock)] },
      workflow,
    );

    const recovered = await proofs.verifyWorkflowRecovery(application, workflow, 3);

    expect(recovered).toMatchObject([{ seams: 1, violations: [] }]);
    expect(given.slice(0, 2)).toEqual([log, clock]);
  });

  it("a store behind a token is refused by name where a component reads it, and nowhere else", async () => {
    const REPORT = new InjectionToken<ConnectedLedger>("REPORT_LEDGER", { effect: "reads" });
    const reports = workflowWith("reports", [REPORT], () => undefined);
    const application = applicationOf({
      workflows: [OrderWorkflow, reports],
      providers: [provide(REPORT, ConnectedLedger)],
    });

    for (const run of [proofs.fuzzWorkflow, proofs.verifyWorkflowRecovery])
      await expect(run(application, reports, 1)).rejects.toThrow(
        /OwnAction .*REPORT_LEDGER.*CostLedgerRepository/su,
      );
    await expectHeld(application);
  });
});

describe("a variable with no value (R11)", () => {
  it("ends the fuzzing as the missing setting it is, not as a finding of each path", async () => {
    const own = defineEnv({ key: env("DETACHED_TEST_KEY_THAT_IS_NOT_SET") });
    @Injectable({ deps: [own] })
    class KeyedService {}
    const workflow = workflowWith("keyed", [KeyedService], () => undefined);

    await expect(
      proofs.fuzzWorkflow(applicationOf({}, workflow), workflow, 1),
    ).rejects.toMatchObject({ code: "config.environment" });
  });
});

describe("a store that cannot be replaced", () => {
  it("one a component injects by its own class is refused before anything is constructed, both named", async () => {
    @Injectable()
    class DiskFiles extends InlineFileRepository {
      constructor() {
        super();
        made.push("files");
      }
    }
    @Injectable({ deps: [DiskFiles] })
    class ArchiveService {
      constructor(readonly files: DiskFiles) {}
    }
    @Action({
      name: "archive-order-action",
      description: "Archives",
      input: { order: OrderDto },
      output: OrderDto,
      timeout: seconds(10),
      effect: "idempotent",
      deps: [Idempotency, ArchiveService],
    })
    class ArchiveOrderAction {
      execute(input: { readonly order: OrderDto }): OrderDto {
        return input.order;
      }
    }
    @WorkflowStart({ name: "archive-workflow-start", description: "An order", input: OrderDto })
    class ArchiveWorkflowStart {}
    @WorkflowFinish({ name: "archived-workflow-finish", description: "Kept", output: OrderDto })
    class ArchivedWorkflowFinish {}
    @Workflow({
      version: "1.0.0",
      defaults: { models: { maxTokens: 1000 } },
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      name: "archive-workflow",
      flow: [
        onStart(ArchiveWorkflowStart).toAction(ArchiveOrderAction).toFinish(ArchivedWorkflowFinish),
      ],
    })
    class ArchiveWorkflow {}
    const application = applicationOf({}, ArchiveWorkflow);

    for (const run of [proofs.fuzzWorkflow, proofs.verifyWorkflowRecovery])
      await expect(run(application, ArchiveWorkflow, 1)).rejects.toThrow(
        /ArchiveService .*DiskFiles.*FileRepository/su,
      );
    expect(made).toEqual([]);
  });
});
