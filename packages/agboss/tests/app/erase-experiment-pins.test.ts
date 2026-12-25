/**
 * #1665: `app.eraseData` reaches the experiments store — an owner's, a thread's and a tenant's sticky pins go with the erasure
 * through the application's own erase surface, whatever store backs it; the experiments themselves (no person) stay.
 */
import { describe, expect } from "vitest";
import { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { experimentOf, pinnedIn, pinOf } from "../../src/testing/contracts/experiment-data.js";
import { testWith } from "../../src/testing/index.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";
import { erasedOn } from "../helpers/erased.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { CheckoutApplication } from "./fixtures/run-context.workflow.js";

sqliteFilePerTest();

const applications = [
  ["in memory", testWith(CheckoutApplication)],
  ["on SQLite", testWith(SqliteCheckoutApplication, { storage: "listed" })],
] as const;

const OTHER = { tenantId: "default" } as const;

describe.each(applications)("#1665: erasure reaches the sticky pins, %s", (_name, test) => {
  async function planted(app: { resolve: <T>(cls: abstract new (...args: never[]) => T) => T }) {
    const store = app.resolve(ExperimentRepository);
    await store.create(experimentOf("exp-1"));
    await pinnedIn(store, pinOf("t-1", "v1", { ...OTHER, ownerId: "u-1" }));
    await pinnedIn(store, pinOf("t-2", "v1", { ...OTHER, ownerId: "u-2" }));
    return store;
  }

  test("an owner's erasure deletes the owner's pins only", async ({ app }) => {
    await app.ready();
    const store = await planted(app);

    await erasedOn(app, { ownerId: "u-1" });

    expect(await store.findPin(pinOf("t-1", "v1", OTHER))).toBeUndefined();
    expect(await store.findPin(pinOf("t-2", "v1", OTHER))).toBeDefined();
    expect(await store.find("exp-1")).toBeDefined();
  });

  test("a thread's erasure deletes that thread's pin", async ({ app }) => {
    await app.ready();
    const store = await planted(app);

    await erasedOn(app, { threadId: "t-2" });

    expect(await store.findPin(pinOf("t-2", "v1", OTHER))).toBeUndefined();
    expect(await store.findPin(pinOf("t-1", "v1", OTHER))).toBeDefined();
  });
});
