import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Application, type ApplicationOptions } from "../../src/application/application.js";
import { InjectionToken, provide, type Class } from "../../src/components/injection.js";
import {
  Action,
  DatabaseStorage,
  Idempotency,
  Injectable,
  ObjectStorage,
  secret,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InlineFileRepository } from "../../src/infrastructure/file.repository.js";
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
