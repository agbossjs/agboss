import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Application, type ApplicationOptions } from "../../src/application/application.js";
import type { ExecutionOutput } from "../../src/app/types.js";
import {
  InjectionToken,
  provide,
  type Class,
  type Provider,
  type Token,
} from "../../src/components/injection.js";
import {
  Action,
  Agent,
  inline,
  Tool,
  ToolCallDecision,
  ToolInterceptor,
  ChildPlacement,
  Injectable,
  Port,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { Logger } from "../../src/infrastructure/logger.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { databaseStorageOf } from "../../src/storage/storage-decorators.js";
import { TestEnvironment, type TestWithOptions } from "../../src/testing/environment.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TestSetupError } from "../../src/testing/errors.js";
import {
  fuzzWorkflowPaths,
  testWith,
  verifyCrashRecovery,
  type TestApp,
} from "../../src/testing/index.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { IN_MEMORY_STORES } from "../helpers/in-memory-stores.js";
import { ListedStoresApplication } from "./fixtures/listed-stores/listed-stores.application.js";
import { ListedOnBaseApplication } from "./fixtures/listed-stores/on-base/listed-on-base.application.js";
import { ProductionStorage, storesFolder } from "./fixtures/listed-stores/stores.js";
import {
  StampDto,
  StampedWorkflowFinish,
  StampOrderAction,
  StampWorkflow,
  StampWorkflowStart,
  stamps,
} from "./fixtures/listed-stores/workflow.js";

/**
 * #1625: `testWith` runs on fresh stores in memory, whatever `@Application` lists; the listed ones come back only when
 * the test says so. Each listed store is a file, so opening one is seen on the disk.
 */

const opened = (): string[] => readdirSync(storesFolder).sort();
const run = (app: TestApp, orderId: string, threadId = orderId): Promise<ExecutionOutput> =>
  execute(app, StampWorkflowStart, { orderId }, { threadId });

beforeEach(() => {
  stamps.length = 0;
});

describe("by default no listed store is opened", () => {
  const test = testWith(ListedStoresApplication, { ...IN_MEMORY_STORES });

  test("a run keeps its rows in memory, and a file store is one in memory", async ({ app }) => {
    const done = await run(app, "o-1");

    expect(done).toFinishWith(StampedWorkflowFinish, { orderId: "o-1" });
    expect(app.get(FileRepository)).toBeInstanceOf(InMemoryFileRepository);
    expect(opened()).toEqual([]);
  });

  test("the same order in the next test is a new one: nothing is shared", async ({ app }) => {
    await run(app, "o-1");

    expect(stamps).toEqual(["o-1"]);
  });

  test("recoverApp keeps the test's stores: what was done before the restart is not done again", async ({
    app,
    recoverApp,
  }) => {
    await run(app, "o-1");

    const again = await recoverApp();
    await run(again, "o-1", "another");

    expect(stamps).toEqual(["o-1"]);
    expect(opened()).toEqual([]);
  });

  testWith(ListedStoresApplication, { ...IN_MEMORY_STORES, instances: 2 })(
    "the instances of one test share them",
    async ({ apps }) => {
      for (const [index, app] of apps.entries()) await run(app, "o-1", `thread-${String(index)}`);

      expect(stamps).toEqual(["o-1"]);
      expect(opened()).toEqual([]);
    },
  );

  testWith(ListedStoresApplication, { ...IN_MEMORY_STORES, profile: "models-only" })(
    "a profile that names no storage does not bring it back; what it sets of the storage still applies",
    async ({ app }) => {
      await run(app, "o-1");

      const { assembled } = await TestEnvironment.of(ListedStoresApplication, {
        profile: "models-only",
      });
      expect(opened()).toEqual([]);
      expect(assembled.storage?.database?.meta).toMatchObject({
        name: "shop-database-storage",
        auditLogTtl: hours(5),
        ledgerEntriesTtl: hours(9),
      });
    },
  );

  testWith(ListedStoresApplication, { ...IN_MEMORY_STORES, profile: "with-storage" })(
    "a profile that names a storage does not open it either: a test of prod's models is none of prod's database",
    async ({ app }) => {
      await run(app, "o-1");

      expect(stamps).toEqual(["o-1"]);
      expect(opened()).toEqual([]);
    },
  );

  it("nor do the suites of --fuzz and --chaos on such a profile", async () => {
    await fuzzWorkflowPaths(ListedStoresApplication, { profile: "with-storage" });
    await TestEnvironment.of(ListedStoresApplication, { profile: "with-storage" });

    expect(opened()).toEqual([]);
  });

  testWith(ListedOnBaseApplication, { ...IN_MEMORY_STORES })(
    "a storage of base.config is every environment's default, not the test's choice",
    async ({ app }) => {
      await run(app, "o-1");

      expect(opened()).toEqual([]);
    },
  );

  it("the suites of --fuzz and --chaos run on them too", async () => {
    await fuzzWorkflowPaths(ListedStoresApplication, { seed: 1 });
    await verifyCrashRecovery(ListedStoresApplication, {
      execute: ({ app }) => run(app, "o-1"),
    });

    expect(opened()).toEqual([]);
  });

  it("the declared application is not changed", async () => {
    await TestEnvironment.of(ListedStoresApplication);
    const { assembled } = await TestEnvironment.of(ListedStoresApplication, { storage: "listed" });

    expect(assembled.storage?.database?.cls).toBe(ProductionStorage);
    expect(databaseStorageOf(ProductionStorage)).toMatchObject({ ledgerEntriesTtl: hours(7) });
  });
});

const applicationOf = (options: Partial<ApplicationOptions>): Class => {
  @Application({
    name: "own-stores-application",
    version: "1.0.0",
    workflows: [StampWorkflow],
    budgets: TEST_BUDGETS,
    ...options,
  })
  class OwnStoresApplication {}
  return OwnStoresApplication;
};

const made: string[] = [];

@Injectable()
class LedgerConnection {
  constructor() {
    made.push("connection");
  }
}
@Injectable({ deps: [LedgerConnection] })
class OwnLedger extends InMemoryCostLedgerRepository {
  constructor(readonly connection: LedgerConnection) {
    super();
    made.push("ledger");
  }
}

/** Assembles the application for a test, then builds it. */
async function built(application: Class, options: TestWithOptions = {}) {
  const environment = await TestEnvironment.of(application, options);
  try {
    return (await environment.newApp()).infrastructure.costLedger;
  } finally {
    await environment.close();
  }
}

@Tool({
  name: "look-tool",
  description: "Looks",
  effect: "read-only",
  input: StampDto,
  output: StampDto,
  timeout: seconds(5),
})
class LookTool {
  execute(input: StampDto): StampDto {
    return input;
  }
}

/** A workflow whose step injects `dep`, with a start of its own. */
function workflowInjecting(dep: Token, providers: readonly Class[] = []): Class {
  @Action({
    name: "archive-order-action",
    description: "Archives",
    input: { order: StampDto },
    output: StampDto,
    timeout: seconds(10),
    effect: "read-only",
    deps: [dep],
  })
  class ArchiveOrderAction {
    execute(input: { readonly order: StampDto }): StampDto {
      return input.order;
    }
  }
  @WorkflowStart({ name: "archive-workflow-start", description: "An order", input: StampDto })
  class ArchiveWorkflowStart {}
  @WorkflowFinish({ name: "archived-workflow-finish", description: "Kept", output: StampDto })
  class ArchivedWorkflowFinish {}
  @Workflow({
    name: "archive-workflow",
    providers: [...providers],
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(ArchiveWorkflowStart).toAction(ArchiveOrderAction).toFinish(ArchivedWorkflowFinish),
    ],
  })
  class ArchiveWorkflow {}
  return ArchiveWorkflow;
}

/** A workflow that lists `providers` and uses none of them. */
function workflowListing(providers: readonly Provider[]): Class {
  @WorkflowStart({ name: "listing-workflow-start", description: "An order", input: StampDto })
  class ListingWorkflowStart {}
  @WorkflowFinish({ name: "listing-workflow-finish", description: "Kept", output: StampDto })
  class ListingWorkflowFinish {}
  @Workflow({
    name: "listing-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    providers: [...providers],
    flow: [onStart(ListingWorkflowStart).toFinish(ListingWorkflowFinish)],
  })
  class ListingWorkflow {}
  return ListingWorkflow;
}

describe("only: what a workflow that is left out lists", () => {
  @Injectable({ deps: [SqliteConnection] })
  class OrderRepository {
    constructor(readonly connection: SqliteConnection) {
      made.push("repository");
    }
  }
  beforeEach(() => {
    made.length = 0;
  });

  it("a repository on the listed storage's connection is neither refused nor constructed", async () => {
    const application = applicationOf({
      workflows: [StampWorkflow, workflowInjecting(OrderRepository, [OrderRepository])],
      storage: ProductionStorage,
    });

    await expect(TestEnvironment.of(application)).rejects.toThrow(
      /OrderRepository injects SqliteConnection/u,
    );
    await expect(built(application, { only: [StampWorkflow] })).resolves.toBeDefined();
    expect(made).toEqual([]);
  });

  it("is there for a workflow of the test that injects it: constructed, or refused as before", async () => {
    const connected = workflowInjecting(LedgerConnection);
    const workflows = [workflowListing([LedgerConnection]), connected];
    await built(applicationOf({ workflows }), { only: [connected] });
    expect(made).toEqual(["connection"]);

    const reading = workflowInjecting(OrderRepository);
    const application = applicationOf({
      workflows: [workflowListing([OrderRepository]), reading],
      storage: ProductionStorage,
    });
    await expect(TestEnvironment.of(application, { only: [reading] })).rejects.toThrow(
      /OrderRepository injects SqliteConnection/u,
    );
  });

  describe("behind what a workflow of the test injects", () => {
    @Port({ effect: "reads" })
    abstract class OrdersPort {
      abstract count(): number;
    }
    abstract class BaseOrders {
      abstract count(): number;
    }
    @Injectable({ deps: [OwnLedger], injectAs: OrdersPort, effect: "reads" })
    class PortOrders extends OrdersPort {
      count(): number {
        return 1;
      }
    }
    @Injectable({ deps: [OwnLedger] })
    class ExtendedOrders extends BaseOrders {
      count(): number {
        return 1;
      }
    }
    @Injectable({ injectAs: OrdersPort, effect: "reads" })
    class FakeOrders extends OrdersPort {
      count(): number {
        return 0;
      }
    }
    const ORDERS = new InjectionToken<BaseOrders>("ORDERS", { effect: "reads" });
    const splitBy = (dep: Token, listed: readonly Provider[]) => {
      const kept = workflowInjecting(dep);
      const workflows = [workflowListing(listed), kept];
      const application = applicationOf({ workflows, providers: [LedgerConnection, OwnLedger] });
      return { application, only: [kept] };
    };

    it.each([
      ["its port", OrdersPort, PortOrders, PortOrders],
      ["its base class", BaseOrders, ExtendedOrders, ExtendedOrders],
      ["its token", ORDERS, provide(ORDERS, ExtendedOrders), ExtendedOrders],
    ] as const)("a class found by %s is refused by name", async (_by, dep, listed, cls) => {
      const { application, only } = splitBy(dep, [listed]);

      await expect(TestEnvironment.of(application, { only })).rejects.toThrow(
        new RegExp(`${cls.name} injects OwnLedger.*storage: "listed"`, "su"),
      );
      expect(made).toEqual([]);
    });

    it.each([
      ["port", OrdersPort, PortOrders, FakeOrders],
      ["token", ORDERS, provide(ORDERS, ExtendedOrders), provide(ORDERS, new FakeOrders())],
    ] as const)("with a stand-in for the %s it is not refused", async (_by, dep, listed, fake) => {
      const { application, only } = splitBy(dep, [listed]);

      await expect(
        TestEnvironment.of(application, { only, services: [fake] }),
      ).resolves.toBeDefined();
      expect(made).toEqual([]);
    });
  });

  it("without only every workflow's providers are constructed at start, as in the application", async () => {
    const workflows = [StampWorkflow, workflowListing([LedgerConnection])];
    await built(applicationOf({ workflows }));
    expect(made).toEqual(["connection"]);
  });
});

describe("a store listed in providers", () => {
  beforeEach(() => {
    made.length = 0;
  });

  it("is replaced as well, with what only it needs", async () => {
    const ledger = await built(applicationOf({ providers: [LedgerConnection, OwnLedger] }));

    expect(ledger).not.toBeInstanceOf(OwnLedger);
    expect(made).toEqual([]);
  });

  it("a class only the store needs, asked for by its base class, is refused by name; its log or clock stays", async () => {
    abstract class LedgerClient {
      abstract ping(): void;
    }
    @Injectable()
    class LiveClient extends LedgerClient {
      constructor() {
        super();
        made.push("client");
      }
      ping(): void {
        made.push("ping");
      }
    }
    @Injectable()
    class LiveLogger extends Logger {
      write(): void {
        // says nothing
      }
    }
    @Injectable({ deps: [LiveClient, LiveLogger] })
    class ClientLedger extends InMemoryCostLedgerRepository {}
    const providers = [LiveClient, LiveLogger, ClientLedger];
    const reading = workflowInjecting(LedgerClient);

    await expect(
      TestEnvironment.of(applicationOf({ workflows: [reading], providers })),
    ).rejects.toThrow(
      /ArchiveOrderAction injects LedgerClient, which the application serves with LiveClient/u,
    );
    const environment = await TestEnvironment.of(applicationOf({ providers }));
    expect(environment.assembled.providers).toContain(LiveLogger);
    await environment.close();
    expect(made).toEqual([]);
  });

  it("is the listed one with storage: listed, and the test's own when `services` gives it", async () => {
    const application = applicationOf({ providers: [LedgerConnection, OwnLedger] });
    @Injectable()
    class TestLedger extends InMemoryCostLedgerRepository {}

    expect(await built(application, { storage: "listed" })).toBeInstanceOf(OwnLedger);
    expect(await built(application, { services: [TestLedger] })).toBeInstanceOf(TestLedger);
  });

  it("one a component injects by its own class is refused by name before anything is constructed", async () => {
    const application = applicationOf({
      workflows: [workflowInjecting(OwnLedger)],
      providers: [LedgerConnection, OwnLedger],
    });

    const refused = TestEnvironment.of(application);
    await expect(refused).rejects.toBeInstanceOf(TestSetupError);
    await expect(refused).rejects.toThrow(
      /ArchiveOrderAction .*OwnLedger.*CostLedgerRepository.*storage: "listed"/su,
    );
    expect(made).toEqual([]);
    // the test's own stand-in, and a test of another workflow, need no refusal
    @Injectable({ deps: [LedgerConnection] })
    class FakeLedger extends OwnLedger {}
    await expect(
      TestEnvironment.of(application, { services: [FakeLedger] }),
    ).resolves.toBeDefined();
  });

  it("one behind a token of the project's own is refused by name where a component reads it, and nowhere else", async () => {
    const REPORT = new InjectionToken<OwnLedger>("REPORT_LEDGER", { effect: "reads" });
    const reading = workflowInjecting(REPORT);
    const application = applicationOf({
      workflows: [StampWorkflow, reading],
      providers: [provide(REPORT, OwnLedger)],
    });

    await expect(TestEnvironment.of(application)).rejects.toThrow(
      /ArchiveOrderAction injects REPORT_LEDGER.*CostLedgerRepository.*storage: "listed"/su,
    );
    await expect(TestEnvironment.of(application, { only: [StampWorkflow] })).resolves.toBeDefined();
    await expect(TestEnvironment.of(application, { storage: "listed" })).resolves.toBeDefined();
    expect(made).toEqual([]);
  });

  it("a connection behind a port, shared with a listed store, is refused by name; a stand-in for the port is the way", async () => {
    @Port({ effect: "reads" })
    abstract class AskPort {
      abstract ask(): string;
    }
    @Injectable({ injectAs: AskPort, effect: "reads" })
    class SharedConnection extends AskPort {
      constructor() {
        super();
        made.push("shared");
      }
      ask(): string {
        return "production";
      }
    }
    @Injectable({ deps: [SharedConnection] })
    class SharedLedger extends InMemoryCostLedgerRepository {}
    @Injectable({ injectAs: AskPort, effect: "reads" })
    class FakeConnection extends AskPort {
      ask(): string {
        return "fake";
      }
    }
    const application = applicationOf({
      workflows: [StampWorkflow, workflowInjecting(AskPort)],
      providers: [SharedConnection, SharedLedger],
    });

    await expect(TestEnvironment.of(application)).rejects.toThrow(
      /ArchiveOrderAction injects AskPort.*SharedConnection.*services: \[Fake\].*storage: "listed"/su,
    );
    await expect(TestEnvironment.of(application, { only: [StampWorkflow] })).resolves.toBeDefined();
    await expect(
      TestEnvironment.of(application, { services: [FakeConnection] }),
    ).resolves.toBeDefined();
    expect(made).toEqual([]);
  });

  it("a repository on the connection of the listed storage is refused by name as well; a profile's storage has one", async () => {
    const application = applicationOf({
      workflows: [workflowInjecting(SqliteConnection)],
      storage: ProductionStorage,
    });

    await expect(TestEnvironment.of(application)).rejects.toThrow(
      /ArchiveOrderAction injects SqliteConnection.*services: \[Fake\].*storage: "listed"/su,
    );
    await expect(TestEnvironment.of(application, { storage: "listed" })).resolves.toBeDefined();
  });

  it("so is one that only a tool interceptor injects: it is constructed as the steps are", async () => {
    @ToolInterceptor({
      name: "audit-tool-interceptor",
      description: "Keeps every call",
      deps: [SqliteConnection],
    })
    class AuditInterceptor {
      constructor(readonly connection: SqliteConnection) {}
      beforeAnyTool(): ToolCallDecision {
        return ToolCallDecision.allow();
      }
    }
    @Agent({
      name: "answer-agent",
      description: "Answers",
      model: "test/model",
      prompt: inline("Answer."),
      input: { order: StampDto },
      output: StampDto,
      tools: [LookTool],
      toolInterceptors: [AuditInterceptor],
    })
    class AnswerAgent {}
    @Workflow({
      name: "answer-workflow",
      version: "1.0.0",
      defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(5) } },
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(StampWorkflowStart).toAgent(AnswerAgent).toFinish(StampedWorkflowFinish)],
    })
    class AnswerWorkflow {}
    const application = applicationOf({
      workflows: [AnswerWorkflow],
      modelProvider: TestModelProvider,
      storage: ProductionStorage,
    });

    await expect(TestEnvironment.of(application)).rejects.toThrow(
      /AuditInterceptor injects SqliteConnection.*storage: "listed"/su,
    );
  });

  it("an isolated child runs in a process of its own, on the listed database: refused by name", async () => {
    const child = workflowInjecting(LedgerConnection);
    const parent = (() => {
      @Workflow({
        name: "parent-workflow",
        version: "1.0.0",
        runTtl: days(7),
        historyTtl: Ttl.Forever,
        flow: [onStart(StampWorkflowStart).toWorkflow(child).toFinish(StampedWorkflowFinish)],
      })
      class ParentWorkflow {}
      return ParentWorkflow;
    })();
    const options = {
      workflows: [parent],
      defaults: { workflows: { placement: ChildPlacement.IsolatedWorker } },
      isolatedWorker: { entry: import.meta.url },
    } as const;

    await expect(
      TestEnvironment.of(applicationOf({ ...options, storage: ProductionStorage })),
    ).rejects.toThrow(/ArchiveWorkflow.*IsolatedWorker.*storage: "listed"/su);
    // nothing listed: a temporary file of its own for each test
    const pathOf = async (): Promise<unknown> => {
      const { assembled } = await TestEnvironment.of(applicationOf(options));
      return assembled.storage?.database?.cls;
    };
    expect(await pathOf()).not.toBe(await pathOf());
  });
});

describe("the way back", () => {
  testWith(ListedStoresApplication, { profile: "with-storage", storage: "listed" })(
    'the storage a profile names is opened with storage: "listed", in the place of the application\'s',
    async ({ app }) => {
      await run(app, "o-1");

      expect(opened()).toContain("profile.sqlite");
      expect(existsSync(join(storesFolder, "production.sqlite"))).toBe(false);
    },
  );

  testWith(ListedStoresApplication, { storage: "listed" })(
    'storage: "listed" runs on what the application lists',
    async ({ app }) => {
      await run(app, "o-1");

      expect(opened()).toContain("production.sqlite");
    },
  );

  it("any other value is refused", async () => {
    const options = { storage: "real" } as object as TestWithOptions;

    await expect(TestEnvironment.of(ListedStoresApplication, options)).rejects.toThrow(
      /storage: "real".*"listed"/su,
    );
  });
});
