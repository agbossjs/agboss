/**
 * #1609: an eval attempt runs on none of the stores the application lists in `@Application({ providers })`, whatever they
 * keep: each is the attempt's own, in memory. A component that takes one by its own class, or behind a token of the
 * project's, leaves nothing to put in its place: the run is refused before anything is constructed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { depsOf, type ContainerOptions } from "../../src/components/container/container.js";
import {
  InjectionToken,
  provide,
  type Class,
  type Provider,
  type Token,
} from "../../src/components/injection.js";
import { EvalStoreError, EvalSuite, evalCase, turn } from "../../src/eval/index.js";
import { builtForEvalOf, isolatedAssembledOf } from "../../src/eval/run/attempt-isolation.js";
import { runEvalSuiteWith } from "../../src/eval/run/public-run.js";
import { Agent, DatabaseStorage, inline, Injectable, Port, Tool, secret } from "../../src/index.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { INFRASTRUCTURE_DEFAULTS, STORE_CONTRACTS } from "../../src/infrastructure/contracts.js";
import { EXECUTION_ID_STORE } from "../../src/infrastructure/execution-id-store.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { SqliteCostLedgerRepository } from "../../src/infrastructure/sqlite/sqlite-cost-ledger.repository.js";
import { SqliteDriver } from "../../src/storage/drivers.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { replyWith } from "../../src/testing/index.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  DeskAgent,
  DeskAnswerDto,
  DeskExecutionContext,
  DeskTenantContext,
  DeskWorkflowStart,
  EvalDeskApplication,
  EvalDeskModelProvider,
  EvalDeskWorkflow,
  EvalEmailPiiPolicy,
} from "../flow/fixtures/eval-desk.fixture.js";

/** Every class of the application that was constructed: a store of its own, or what stores are made of. */
const made: string[] = [];

@Injectable()
class StoreConnection {
  constructor() {
    made.push("connection");
  }
}

/** A store of `contract` as a project or a package has one: a class of its own, on a connection. */
function ownStoreOf(contract: Class): Class {
  const base = INFRASTRUCTURE_DEFAULTS.get(contract) as new (...args: unknown[]) => object;
  const deps = depsOf(base);
  @Injectable({ deps: [...deps, StoreConnection] as never })
  class OwnStore extends base {
    constructor(...args: unknown[]) {
      super(...args.slice(0, deps.length));
      made.push(contract.name);
    }
  }
  return OwnStore;
}

const OWN = new Map(STORE_CONTRACTS.map((contract) => [contract, ownStoreOf(contract)]));
const ownOf = (contract: Class): Class => {
  const own = OWN.get(contract);
  if (own === undefined) throw new Error(`no store of ${contract.name}`);
  return own;
};
const OwnLedger = ownOf(CostLedgerRepository);

const deskOf = (providers: readonly Provider[], storage?: Class): Class => {
  @Application({
    name: "listed-stores-desk-application",
    modelProvider: EvalDeskModelProvider,
    providers: [EvalDeskModelProvider, ...providers],
    version: "1.0.0",
    workflows: [EvalDeskWorkflow],
    tenantContext: DeskTenantContext,
    executionContext: DeskExecutionContext,
    piiPolicies: [EvalEmailPiiPolicy],
    budgets: TEST_BUDGETS,
    ...(storage === undefined ? {} : { storage }),
  })
  class ListedStoresDeskApplication {}
  return ListedStoresDeskApplication;
};

const processEnv = { EVAL_DESK_API_KEY: "k", EVAL_PII_SECRET: "a-key-of-the-suite" };

@EvalSuite({
  name: "listed-stores-eval-suite",
  start: DeskWorkflowStart,
  cases: [
    evalCase({
      name: "one",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-1" },
      turns: [turn({ text: "Where is order 9?" })],
    }),
  ],
})
class ListedStoresEvalSuite {}

let environment: TestEnvironment | undefined;

/** Builds the application as a run does, over scripted models, and closes it. */
async function builtAndClosed(application: Class, container: ContainerOptions = {}) {
  environment = await TestEnvironment.of(EvalDeskApplication);
  const gateway = createScriptedGateway(environment.book, environment.clock);
  const built = await builtForEvalOf(application, { processEnv, gateway, container });
  await built.app.close();
  return built;
}

beforeEach(() => {
  made.length = 0;
});
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

describe("#1609: the stores listed in providers are none of an attempt's", () => {
  it.each([...OWN].map(([contract, own]) => [contract.name, own] as const))(
    "%s: the listed one is out of every listing and is never constructed, nor its connection",
    async (_name, own) => {
      const application = deskOf([StoreConnection, own]);
      const isolated = isolatedAssembledOf(await applicationOf(application, { processEnv }));

      const listed = [
        ...isolated.providers,
        ...isolated.modules.flatMap(({ providers, services = [] }) => [...providers, ...services]),
      ];
      expect(listed).not.toContain(own);
      expect(listed).not.toContain(StoreConnection);
      await builtAndClosed(application);
      expect(made).toEqual([]);
    },
  );

  it("a whole run with every one of them listed constructs none", async () => {
    const application = deskOf([StoreConnection, ...OWN.values()]);
    environment = await TestEnvironment.of(application);
    environment
      .mockModel(DeskAgent)
      .thenReturn(
        replyWith(DeskAnswerDto, { text: "Shipped." }),
        replyWith(DeskAnswerDto, { text: "Shipped." }),
      );
    const gateway = createScriptedGateway(environment.book, environment.clock);

    const report = await runEvalSuiteWith(application, ListedStoresEvalSuite, {
      runs: 2,
      processEnv,
      seams: { gateway },
    });

    expect(report.cases[0]?.passed).toBe(2);
    expect(made).toEqual([]);
  });

  it("an application that listed a file store keeps files in memory, an attempt's base too", async () => {
    const own = ownOf(FileRepository);
    const isolated = isolatedAssembledOf(
      await applicationOf(deskOf([StoreConnection, own]), { processEnv }),
    );
    const again = isolatedAssembledOf(isolated);

    const files = (found: typeof isolated) =>
      found.modules
        .flatMap(({ providers }) => providers)
        .filter((one) => one === InMemoryFileRepository);
    expect(files(isolated)).toHaveLength(1);
    expect(again).toBe(isolated);
  });

  it("the ids a cluster's lease store keeps in a durable one go with it", async () => {
    const lease = ownOf(ExecutionLeaseRepository);
    const durable = ownStoreOf(ExecutionLeaseRepository);
    @Injectable({ deps: [EXECUTION_ID_STORE] })
    class ClusterLeases extends (lease as new (...args: unknown[]) => object) {}

    await builtAndClosed(
      deskOf([StoreConnection, ClusterLeases, provide(EXECUTION_ID_STORE, durable as never)]),
    );

    expect(made).toEqual([]);
  });
});

describe("#1609: a store nothing can stand in for refuses the run", () => {
  const LEDGER = new InjectionToken<object>("the-ledger");
  @Port({ effect: "reads" })
  abstract class SpendPort {}

  const readerOf = (token: Token): Class => {
    @Injectable({ deps: [token] as never, injectAs: SpendPort, effect: "reads" })
    class SpendReader extends SpendPort {
      constructor() {
        super();
        made.push("reader");
      }
    }
    return SpendReader;
  };

  const refusalOf = async (application: Class): Promise<unknown> =>
    runEvalSuiteWith(application, ListedStoresEvalSuite, { processEnv }).catch(
      (error: unknown) => error,
    );

  it.each([
    ["its own class", OwnLedger, OwnLedger, /injects OwnStore.*by its own class/u],
    ["a token", LEDGER, provide(LEDGER, OwnLedger), /injects the-ledger, behind which/u],
  ] as const)("injected by %s", async (_by, token, listed, text) => {
    const refused = await refusalOf(deskOf([StoreConnection, listed, readerOf(token)]));

    expect(refused).toBeInstanceOf(EvalStoreError);
    expect(refused).toMatchObject({
      name: "EvalStoreError",
      code: "eval.store-not-isolated",
      component: "SpendReader",
      message: expect.stringMatching(text) as string,
    });
    expect((refused as Error).message).toContain("inject its contract, CostLedgerRepository");
    expect(made).toEqual([]);
  });

  it("injected by its own class though no provider lists it: the container would construct it", async () => {
    expect(await refusalOf(deskOf([readerOf(OwnLedger)]))).toBeInstanceOf(EvalStoreError);
    expect(made).toEqual([]);
  });

  it("a store of the storage component injected by its own class is refused alike", async () => {
    @DatabaseStorage({
      name: "unreachable-database-storage",
      description: "a SQLite file in a folder that does not exist",
      driver: SqliteDriver({ path: "/nonexistent-agboss-folder/never.sqlite" }),
      auditLogTtl: hours(1),
      ledgerEntriesTtl: hours(1),
      piiSecret: secret("EVAL_PII_SECRET"),
    })
    class UnreachableStorage {}

    expect(
      await refusalOf(deskOf([readerOf(SqliteCostLedgerRepository)], UnreachableStorage)),
    ).toMatchObject({ code: "eval.store-not-isolated", store: "SqliteCostLedgerRepository" });
  });

  it("a suite of one node refuses a tool that injects one", async () => {
    @Tool({
      name: "spend-tool",
      description: "Reads the spend",
      effect: "read-only",
      input: DeskAnswerDto,
      output: DeskAnswerDto,
      timeout: seconds(5),
      deps: [OwnLedger],
    })
    class SpendTool {
      execute(input: DeskAnswerDto): DeskAnswerDto {
        return input;
      }
    }
    @Agent({
      name: "spend-agent",
      description: "Tells the spend",
      prompt: inline("Answer."),
      model: "eval-desk/chat",
      tools: [SpendTool],
      output: DeskAnswerDto,
    })
    class SpendAgent {}
    @EvalSuite({
      name: "spend-agent-eval-suite",
      target: SpendAgent,
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-1" },
      cases: [evalCase({ name: "one", input: "How much?" })],
    })
    class SpendAgentEvalSuite {}

    await expect(runEvalSuiteWith(deskOf([]), SpendAgentEvalSuite)).rejects.toMatchObject({
      code: "eval.store-not-isolated",
      component: "SpendTool",
    });
    expect(made).toEqual([]);
  });

  it("injected by its contract it is the attempt's: the component runs on the store in memory", async () => {
    await builtAndClosed(deskOf([StoreConnection, OwnLedger, readerOf(CostLedgerRepository)]));
    expect(made).toEqual(["reader"]);
  });

  it("what the caller itself gives in its place is no store of the application's, for the attempts too", async () => {
    const container = { overrides: new Map<Token, unknown>([[OwnLedger, {}]]) };
    const application = deskOf([StoreConnection, OwnLedger, readerOf(OwnLedger)]);
    const built = await builtAndClosed(application, container);

    expect(made).toEqual(["reader"]);
    expect(isolatedAssembledOf(built.assembled)).toBe(built.assembled);
  });
});
