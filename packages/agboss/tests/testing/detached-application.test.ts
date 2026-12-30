import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Application, type ApplicationOptions } from "../../src/application/application.js";
import { InjectionToken, provide, type Class, type Token } from "../../src/components/injection.js";
import {
  Action,
  ChildPlacement,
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
import { openSqliteDatabase } from "../../src/infrastructure/sqlite/sqlite-open.js";
import { openedSqliteOf } from "../../src/infrastructure/sqlite/sqlite-shared-memory.js";
import {
  SQLITE_SCHEMA_VERSION,
  MIGRATED_FROM,
} from "../../src/infrastructure/sqlite/sqlite-schema-version.js";
import { detachedApplicationOf, newDetachment } from "../../src/testing/detached-application.js";
import { detachedPartsOf } from "../../src/testing/detached-workflow.js";
import { TestSetupError } from "../../src/testing/errors.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { Clock, SystemClock } from "../../src/infrastructure/clock.js";
import { Logger, SilentLogger } from "../../src/infrastructure/logger.js";
import { InlineFileRepository, FileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { StoreClock } from "../../src/infrastructure/clock.js";
import { ProofSqliteConnection } from "../../src/testing/proof-database.js";
import { asFixture } from "../helpers/as-fixture.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { DATABASE_SETTINGS } from "../../src/storage/settings.js";
import { ModelProvider } from "../../src/models/model-provider.decorator.js";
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

    // nothing else finds the connection by another name: it goes with the store
    const detachment = newDetachment();
    const { TestEnvironment } = await import("../../src/testing/environment.js");
    await TestEnvironment.of(
      detachedApplicationOf(
        applicationOf({ providers: [OwnConnection, OwnLedger] }),
        undefined,
        detachment,
      ),
    );
    expect(detachment.shared.size).toBe(0);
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

describe("openedSqliteOf and detached guards", () => {
  it("opens a SQLite file read-only when isReadOnly is true, and writable otherwise", () => {
    const file = join(dir, "shared-check.sqlite");
    const now = new Date("2026-01-01T00:00:00.000Z");
    const writable = openedSqliteOf({ kind: "sqlite", path: file }, file, now);
    expect(writable.mutex).toBeDefined();
    writable.database.exec("CREATE TABLE items (id INTEGER)");
    writable.database.exec("INSERT INTO items VALUES (1)");
    expect(writable.database.prepare("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 1 });
    writable.database.close();

    const readOnly = openedSqliteOf({ kind: "sqlite", path: file, isReadOnly: true }, file, now);
    expect(readOnly.mutex).toBeDefined();
    expect(() => {
      readOnly.database.exec("INSERT INTO items VALUES (2)");
    }).toThrow(/readonly/iu);
    readOnly.database.close();
  });

  it("checks live leases against the supplied now timestamp", () => {
    const file = join(dir, "live-lease-check.sqlite");
    const expiryMs = Date.parse("2026-06-01T00:00:00.000Z");
    const db = openSqliteDatabase(file);
    db.exec(
      `CREATE TABLE agboss_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
       INSERT INTO agboss_schema (id, version) VALUES (1, ${String(MIGRATED_FROM)});
       CREATE TABLE execution_leases (thread_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, released INTEGER NOT NULL DEFAULT 0, lease_epoch INTEGER NOT NULL DEFAULT 1);
       INSERT INTO execution_leases (thread_id, expires_at, released, lease_epoch) VALUES ('t1', ${String(expiryMs)}, 0, 1);`,
    );
    db.close();

    // before lease expiry: refused with StoreError.LiveLeases
    expect(() =>
      openedSqliteOf({ kind: "sqlite", path: file }, file, new Date("2026-01-01T00:00:00.000Z")),
    ).toThrow(/live execution lease/iu);
    // after lease expiry: migrates cleanly
    const migrated = openedSqliteOf(
      { kind: "sqlite", path: file },
      file,
      new Date("2027-01-01T00:00:00.000Z"),
    );
    expect(
      migrated.database.prepare("SELECT version FROM agboss_schema WHERE id = 1").get(),
    ).toEqual({ version: SQLITE_SCHEMA_VERSION });
    migrated.database.close();
  });

  it("refuses an application with a ChildPlacement.IsolatedWorker child", async () => {
    @WorkflowStart({ name: "iso-child-start", description: "d", input: OrderDto })
    class ChildStart {}
    @WorkflowFinish({ name: "iso-child-finish", description: "d", output: OrderDto })
    class ChildFinish {}
    @Workflow({
      name: "iso-child-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      placement: ChildPlacement.IsolatedWorker,
      flow: [onStart(ChildStart).toFinish(ChildFinish)],
    })
    class ChildWorkflow {}
    @WorkflowStart({ name: "iso-parent-start", description: "d", input: OrderDto })
    class ParentStart {}
    @Workflow({
      name: "iso-parent-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(ParentStart).toWorkflow(ChildWorkflow).toFinish(ChildFinish)],
    })
    class ParentWorkflow {}
    const app = applicationOf({ isolatedWorker: { entry: "file:///app/main.js" } }, ParentWorkflow);
    const { TestEnvironment } = await import("../../src/testing/environment.js");
    await expect(TestEnvironment.of(detachedApplicationOf(app))).rejects.toThrow(
      new TestSetupError({
        message:
          "ChildWorkflow runs with ChildPlacement.IsolatedWorker, in a process of its own over a database the processes share: a proof with no test starts neither — write a test of the workflow and run the proof there",
      }),
    );
  });

  it("detachedPartsOf leaves non-function values untouched and treats syntax errors without the missing-table hint", async () => {
    let seenIsOpen: unknown = "unset";
    @Injectable({ deps: [SqliteConnection], effect: "writes-db" })
    class RawSqlRepo {
      constructor(private readonly connection: SqliteConnection) {}
      runBadSql(): void {
        seenIsOpen = this.connection.database.isOpen;
        this.connection.database.prepare("NOT VALID SQL").run();
      }
    }
    const wf = workflowWith("bad-sql", [RawSqlRepo], (r: RawSqlRepo) => {
      r.runBadSql();
    });
    const caught: unknown = await proofs.verifyWorkflowRecovery(applicationOf({}, wf), wf, 1).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(seenIsOpen).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/syntax error/iu);
    expect((caught as Error).message).not.toMatch(/empty SQLite database in memory/u);
  });

  it("does not append the missing-table hint when 'no such table:' has extra prefix or suffix text", () => {
    const db = new ProofSqliteConnection(new InMemoryDatabase(), new StoreClock()).database;
    expect(db.isOpen).toBe(true);
    db.exec(
      `CREATE TABLE IF NOT EXISTS trigger_err (msg TEXT);
       CREATE TRIGGER IF NOT EXISTS tr_err BEFORE INSERT ON trigger_err
       BEGIN SELECT RAISE(ABORT, NEW.msg); END;`,
    );
    for (const message of ["prefix: no such table: foo", "no such table: foo extra"]) {
      const caught = (() => {
        try {
          db.exec(`INSERT INTO trigger_err (msg) VALUES ('${message}')`);
          return undefined;
        } catch (error: unknown) {
          return error;
        }
      })();
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain(message);
      expect((caught as Error).message).not.toMatch(/empty SQLite database in memory/u);
    }
    expect(() => db.prepare("SELECT * FROM missing_tbl")).toThrow(
      /empty SQLite database in memory/u,
    );
  });

  it("detachedPartsOf filters model providers, checks workflow components, handles plain deps, and scopes near modules", () => {
    @Injectable()
    class PlainService {}
    @Port({ effect: "reads" })
    abstract class ScopedPort {}
    @Injectable({ injectAs: ScopedPort, effect: "reads" })
    class SafeScopedImpl extends ScopedPort {}
    @Injectable({ injectAs: ScopedPort, effect: "reads" })
    class OtherWorkflowScopedImpl extends ScopedPort {}
    @Injectable({ deps: [ScopedPort] })
    class ScopedConsumer {}
    @Injectable({ deps: [PlainService] })
    class NeedsPlain {}
    const VALUE_TOKEN = new InjectionToken<string>("VALUE_TOKEN");
    @Injectable({ deps: [InMemoryCostLedgerRepository] })
    class NeedsBuiltin {}
    @Injectable({ deps: [VALUE_TOKEN] })
    class NeedsValue {}
    @Injectable({ deps: [Clock] })
    class NeedsClock {}
    @Injectable()
    class UnreplaceableOwn extends InlineFileRepository {}
    @Injectable({ deps: [UnreplaceableOwn] })
    class MidUnreplaceable {}
    @Injectable({ deps: [MidUnreplaceable] })
    class OuterUnreplaceable {}
    @ModelProvider({
      name: "detached-model-provider",
      timeout: seconds(10),
      maxStreamDuration: seconds(30),
      deps: [UnreplaceableOwn],
    })
    class UnreplaceableModelProvider {
      constructor(readonly own: UnreplaceableOwn) {}
      complete(): Promise<never> {
        return Promise.reject(new Error("not called"));
      }
    }

    const detachment = newDetachment();
    const parts = detachedPartsOf(
      {
        modules: [
          {
            providers: [
              provide(VALUE_TOKEN, "hello"),
              SystemClock,
              InMemoryCostLedgerRepository,
              PlainService,
              SafeScopedImpl,
              NeedsPlain,
              NeedsBuiltin,
              NeedsValue,
              NeedsClock,
              UnreplaceableOwn,
              MidUnreplaceable,
              OuterUnreplaceable,
            ],
          },
          { providers: [OtherWorkflowScopedImpl] },
        ],
        workflows: [
          {
            graph: {
              type: OrderWorkflow,
              nodes: new Map(),
              starts: [],
              launches: [],
              workflow: "order-workflow",
            },
            components: [
              TestModelProvider,
              UnreplaceableModelProvider,
              NeedsPlain,
              ScopedConsumer,
              NeedsBuiltin,
              NeedsValue,
              NeedsClock,
            ],
          },
        ],
        observers: [],
        budgets: [],
      } as never,
      detachment,
    );
    expect(parts.services.length).toBeGreaterThanOrEqual(2);
    expect(parts.storage).toBeUndefined();
    expect(parts.hasSeams).toBe(false);

    // omitting workflow.components is treated as empty
    const withoutComponents = detachedPartsOf(
      {
        modules: [{ providers: [] }],
        workflows: [
          {
            graph: {
              type: OrderWorkflow,
              nodes: new Map(),
              starts: [],
              launches: [],
              workflow: "order-workflow",
            },
          },
        ],
        observers: [],
        budgets: [],
      } as never,
      newDetachment(),
    );
    expect(withoutComponents.storage).toBeUndefined();
    expect(withoutComponents.hasSeams).toBe(false);

    // a non-model component in workflow.components that reaches an unreplaceable store is refused
    expect(() =>
      detachedPartsOf(
        {
          modules: [{ providers: [UnreplaceableOwn, MidUnreplaceable] }],
          workflows: [
            {
              graph: {
                type: OrderWorkflow,
                nodes: new Map(),
                starts: [],
                launches: [],
                workflow: "order-workflow",
              },
              components: [MidUnreplaceable],
            },
          ],
          observers: [],
          budgets: [],
        } as never,
        newDetachment(),
      ),
    ).toThrow(/MidUnreplaceable .*UnreplaceableOwn/su);
  });

  it("detachedPartsOf allows custom non-store infrastructure, keeps store contracts as contracts, and ignores non-class own providers without a contract", () => {
    @Injectable({ injectAs: Clock })
    class CustomClock extends SystemClock {}
    @Injectable({ deps: [Clock] })
    class NeedsCustomClock {}
    @Injectable({ injectAs: FileRepository })
    class CustomFileStore extends InlineFileRepository {}
    @Injectable({ deps: [FileRepository] })
    class NeedsFileContract {}

    const allowed = detachedPartsOf(
      asFixture<Parameters<typeof detachedPartsOf>[0]>({
        modules: [
          {
            providers: [CustomClock, NeedsCustomClock, CustomFileStore, NeedsFileContract],
          },
        ],
        workflows: [
          {
            graph: {
              type: OrderWorkflow,
              nodes: new Map(),
              starts: [],
              launches: [],
              workflow: "order-workflow",
            },
            components: [NeedsCustomClock, NeedsFileContract],
          },
        ],
        observers: [],
        budgets: [],
      }),
      newDetachment(),
    );
    expect(allowed.storage).toBeUndefined();

    const STORE_TOKEN = new InjectionToken<string>("STORE_TOKEN");
    @Injectable({ deps: [STORE_TOKEN] })
    class NeedsStoreToken {}
    @WorkflowStart({ name: "tok-start", description: "Start", input: OrderDto })
    class TokStart {}
    @WorkflowFinish({ name: "tok-finish", description: "Finish", output: OrderDto })
    class TokFinish {}
    @Workflow({
      name: "tok-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      modelProvider: TestModelProvider,
      providers: [provide(STORE_TOKEN, "not-a-store")],
      flow: [onStart(TokStart).toFinish(TokFinish)],
      defaults: { actions: { timeout: seconds(30) }, models: { maxTokens: 1000, temperature: 0 } },
    })
    class TokWorkflow {}
    const tokenDetachment = newDetachment();
    tokenDetachment.tokens.set(STORE_TOKEN, FileRepository);
    expect(() =>
      detachedPartsOf(
        asFixture<Parameters<typeof detachedPartsOf>[0]>({
          modules: [{ providers: [] }],
          workflows: [
            {
              graph: {
                type: TokWorkflow,
                nodes: new Map(),
                starts: [],
                launches: [],
                workflow: "tok-workflow",
              },
              components: [NeedsStoreToken],
            },
          ],
          observers: [],
          budgets: [],
        }),
        tokenDetachment,
      ),
    ).toThrow(/STORE_TOKEN/u);
  });
});
