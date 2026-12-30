/**
 * #1665, #1609: the experiment stores and the source of a derived row on their own: which keys of the source's fence row refuse it,
 * how a shadow is bound to its source, a page's order, and the words of a refusal.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { recordsOrder } from "../../src/infrastructure/experiment-query.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  boundToSourceInMemory,
  isSourceErasedInMemory,
} from "../../src/infrastructure/in-memory-erasure-source.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import {
  boundToSource,
  isSourceErased,
} from "../../src/infrastructure/sqlite/sqlite-erasure-source.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExperimentRepository } from "../../src/infrastructure/sqlite/sqlite-experiment.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { experimentOf, pinnedIn, pinOf, T0 } from "../../src/testing/contracts/experiment-data.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../infrastructure/contracts/store-kinds.js";

const inMemory = () => {
  const database = new InMemoryDatabase();
  const clock = storeClockOf(new VirtualClock());
  return {
    experiments: new InMemoryExperimentRepository(database),
    leases: new InMemoryExecutionLeaseRepository(clock, applicationOn(":memory:"), database),
    isErased: (rootExecutionId: string) =>
      isSourceErasedInMemory(database, { tenantId: "t", rootExecutionId }),
    bound: (root: QueuedRootExecution) => boundToSourceInMemory(database, root),
  };
};

const sqlite = () => {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  const clock = storeClockOf(new VirtualClock());
  return {
    experiments: new SqliteExperimentRepository(connection),
    leases: new SqliteExecutionLeaseRepository(connection, clock, applicationOn(path)),
    isErased: (rootExecutionId: string) =>
      isSourceErased(connection.database, { tenantId: "t", rootExecutionId }),
    bound: (root: QueuedRootExecution) => boundToSource(connection.database, root),
  };
};

const SOURCE = { tenantId: "t", executionId: "source", ownerId: "u1", threadId: "th1" };
const shadowOf = (sourceExecutionId?: string) =>
  queuedRoot("shadow", { tenantId: "t", threadId: "th-shadow", sourceExecutionId });

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("the source of a derived row on %s", (_name, make) => {
  it.each<[string, ErasureScope, boolean]>([
    ["its owner", { kind: ErasureKind.Owner, tenantId: "t", ownerId: "u1" }, true],
    ["its thread", { kind: ErasureKind.Thread, tenantId: "t", threadId: "th1" }, true],
    ["another owner", { kind: ErasureKind.Owner, tenantId: "t", ownerId: "u2" }, false],
  ])("named by its id alone, under an erasure of %s", async (_what, selector, isRefused) => {
    const { leases, isErased, bound } = make();
    await leases.claimExecutionId(SOURCE);
    expect(isErased("source")).toBe(false);

    await leases.openErasure({ jobId: "job", selector, options: "{}" });

    expect(isErased("source")).toBe(isRefused);
    expect(bound(shadowOf("source")) === undefined).toBe(isRefused);
  });

  it("a shadow takes its source's owner, none when the source has no fence row; a root of no source is left as it is", async () => {
    const { leases, bound } = make();
    await leases.claimExecutionId(SOURCE);
    const root = shadowOf();

    expect(bound(shadowOf("source"))?.ownerId).toBe("u1");
    expect(bound({ ...shadowOf("unknown"), executionId: "shadow-2" })?.ownerId).toBeUndefined();
    expect(bound(root)).toBe(root);
  });
});

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("the experiment store on %s, in its own words (#1609)", (_name, make) => {
  it("answers a ping, and names the limit it refuses", async () => {
    const { experiments } = make();

    await expect(experiments.ping()).resolves.toBeUndefined();
    await expect(experiments.list({ limit: 0 })).rejects.toThrow(
      "limit is a whole number of 1 or more",
    );
  });

  it("keeps an execution's pin, and an erasure reports no store it left out", async () => {
    const { experiments } = make();
    const pin = pinOf("run-1", "v1", { kind: "execution", threadId: undefined });

    expect(await pinnedIn(experiments, pin)).toMatchObject({
      kind: "execution",
      subjectKey: "run-1",
    });
    const report = await experiments.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "acme" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(report.erased.agboss_experiment_sticky_pins).toBe(1);
    expect(report.notSelected).toEqual([]);
  });
});

it("an unreadable row is named by what it is: an experiment, or a sticky pin", async () => {
  const connection = connectionTo(temporarySqlitePath());
  const store = new SqliteExperimentRepository(connection);
  await store.create(experimentOf("exp-1"));
  await pinnedIn(store, pinOf("th1"));
  connection.database.exec("UPDATE agboss_experiments SET doc = x'00'");
  connection.database.exec("UPDATE agboss_experiment_sticky_pins SET created_at = 'never'");
  const refusalOf = (read: Promise<unknown>) =>
    read.then(
      () => undefined,
      (error: unknown) => error,
    );

  const experiment = await refusalOf(store.find("exp-1"));
  const pin = await refusalOf(store.findPin(pinOf("th1")));

  expect(experiment).toBeInstanceOf(StoreError.UnreadableRecord);
  expect(String(experiment)).toMatch(/\bexperiment\b/);
  expect(pin).toBeInstanceOf(StoreError.UnreadableRecord);
  expect(String(pin)).toContain("experiment sticky pin");
});

it("two experiments of one instant are ordered by id, each way, and one is level with itself", () => {
  const [a, b] = ["a", "b"].map((experimentId) => ({ createdAt: T0, experimentId }));
  if (a === undefined || b === undefined) throw new Error("two");

  expect([recordsOrder(a, b), recordsOrder(b, a), recordsOrder(a, a)]).toEqual([-1, 1, 0]);
});
