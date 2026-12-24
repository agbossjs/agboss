/** #1625: the setup file `named-storage.ts` is on, and its rule refuses a `testWith` that would replace listed stores without a word. */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import { InMemoryDatabaseStorage } from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { IN_MEMORY_STORES } from "../helpers/in-memory-stores.js";
import { ListedStoresApplication } from "../testing/fixtures/listed-stores/listed-stores.application.js";
import { StampWorkflow } from "../testing/fixtures/listed-stores/workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { assertStorageNamed } from "./named-storage-rule.js";

const applicationWith = (stores: { storage?: Class; providers?: Class[] }): Class => {
  @Application({
    name: "named-storage-application",
    version: "1.0.0",
    workflows: [StampWorkflow],
    budgets: TEST_BUDGETS,
    ...stores,
  })
  class NamedStorageApplication {}
  return NamedStorageApplication;
};

/** A ledger of the project's own. */
class SpyLedgerRepository extends InMemoryCostLedgerRepository {}

describe("the rule", () => {
  const refusalOf = (application: Class, options: object = {}): (() => void) => {
    return () => {
      assertStorageNamed(application, options, "somewhere.test.ts:7:3");
    };
  };

  it("refuses a call that names no stores: its place, the listed ones and the remedy are told", () => {
    const refusal = refusalOf(ListedStoresApplication, { instances: 2 });

    expect(refusal).toThrow("testWith(ListedStoresApplication) at somewhere.test.ts:7:3");
    expect(refusal).toThrow(
      /lists ShopDatabaseStorage, ProductionObjects, .*storage: "listed".*\.\.\.IN_MEMORY_STORES/,
    );
  });

  it("counts one store in providers, a subclass of one in memory too", () => {
    expect(refusalOf(applicationWith({ providers: [SpyLedgerRepository] }))).toThrow(
      "the application lists SpyLedgerRepository",
    );
  });

  it("refuses what it cannot read, rather than let it pass", () => {
    expect(refusalOf(StampWorkflow)).toThrow("the stores of StampWorkflow cannot be read");
  });

  it("takes either name", () => {
    expect(refusalOf(ListedStoresApplication, { storage: "listed" })).not.toThrow();
    expect(refusalOf(ListedStoresApplication, { ...IN_MEMORY_STORES })).not.toThrow();
  });

  it.each([
    ["no store at all", {}],
    ["the storage in memory", { storage: InMemoryDatabaseStorage }],
    ["the framework's store in memory", { providers: [InMemoryCostLedgerRepository] }],
  ])("asks for no word when the application lists none of its own: %s", (_name, stores) => {
    expect(refusalOf(applicationWith(stores))).not.toThrow();
  });
});

// the setup file is on: the same test of the same application, but for the word
describe("a testWith of an application that lists stores", () => {
  const assembled = ({ app }: WorkflowFixtures): void => {
    expect(app).toBeDefined();
  };

  testWith(ListedStoresApplication, { ...IN_MEMORY_STORES })("runs once it names them", assembled);
  testWith(ListedStoresApplication).fails("fails when it names none", assembled);
});
