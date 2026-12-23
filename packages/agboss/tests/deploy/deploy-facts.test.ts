/** #1617: what `agboss deploy` reads from an assembled application, and the role a workload names. */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { deployFactsOf } from "../../src/deploy/index.js";
import { roleOf } from "../../src/deploy/deploy-read.js";
import { DatabaseStorage } from "../../src/index.js";
import { assembledStorageOf } from "../../src/storage/storage-assembly.js";
import { defineStorageDriver, StorageRole } from "../../src/stores/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { NoteWorkflow } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

@Application({
  name: "facts-application",
  modelProvider: TestModelProvider,
  version: "2.1.0",
  workflows: [NoteWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(12), maxConcurrentSteps: 3 },
  deployment: { scaleToZero: true },
})
class FactsApplication {}

/** The facts of the application on a shared database whose driver has `settings`. */
async function factsWith(settings: Record<string, unknown>) {
  const driver = defineStorageDriver({
    role: StorageRole.Database,
    backend: "shared-sql",
    describes: "a shared database",
    settings: { kind: "shared-sql", ...settings },
    providers: [],
  });
  @DatabaseStorage({ driver, auditLogTtl: days(1), ledgerEntriesTtl: days(1) })
  class SharedDatabaseStorage {}
  return deployFactsOf({
    ...(await applicationOf(FactsApplication)),
    storage: assembledStorageOf(SharedDatabaseStorage),
  });
}

describe("#1617: deployFactsOf", () => {
  it("reads the name, the version, the shutdown, the step cap and scaleToZero as they are declared", async () => {
    expect(await factsWith({ poolSize: 25 })).toEqual({
      applicationName: "facts-application",
      applicationVersion: "2.1.0",
      shutdownTimeoutMs: 12_000,
      maxConcurrentSteps: 3,
      scaleToZero: true,
      backend: "shared-sql",
      poolSize: 25,
    });
  });

  it("the pool is the driver's poolSize, else its max, else ten; a value that is no count is not one", async () => {
    expect((await factsWith({ poolSize: 7, max: 9 })).poolSize).toBe(7);
    expect((await factsWith({ max: 9 })).poolSize).toBe(9);
    for (const poolSize of [undefined, 0, -1, 2.5, "20"])
      expect((await factsWith({ poolSize })).poolSize).toBe(10);
  });

  it("an application with no database storage has no backend", async () => {
    const facts = deployFactsOf(await applicationOf(FactsApplication));

    expect([facts.backend, facts.poolSize]).toEqual([undefined, 10]);
  });
});

describe("#1617: roleOf", () => {
  it("the label wins, then --role; an argument that follows no --role names nothing", () => {
    expect(roleOf("ingress", ["--role", "worker"])).toBe(ExecutionRole.Ingress);
    expect(roleOf(undefined, ["serve", "--role", "worker"])).toBe(ExecutionRole.Worker);
    expect(roleOf(undefined, ["worker"])).toBe(ExecutionRole.All);
    expect(roleOf(undefined, ["--role"])).toBe(ExecutionRole.All);
    expect(roleOf("nothing", [])).toBe(ExecutionRole.All);
    expect(roleOf("migrate", [])).toBe("migrate");
  });
});
