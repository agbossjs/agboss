/**
 * #1471 (ADR-0037) — `app.eraseData` as an application wires it: the key an actor is anonymised under (the storage's
 * own `anonymisationSecret`, else the application's PII key, else none), the stores that guard their writes with it,
 * the recovery sweep that finishes a request nobody runs, and the pauses an actor request moves.
 */
import { describe, expect } from "vitest";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { asFixture } from "../helpers/as-fixture.js";
import { actorKeyringOf, boundActorKeyring } from "../../src/application/actor-keyring.js";
import { createAppWith } from "../../src/application/create-app.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  PausedExecutionRepository,
  PauseStatus,
} from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { SqliteActorApplication } from "../infrastructure/sqlite/fixtures/actor.application.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { RefundDeskApplication } from "../judges/fixtures/rag-judge.workflow.js";
import { CheckoutApplication } from "./fixtures/run-context.workflow.js";

sqliteFilePerTest();

const ACTOR = "emp-7";
const KEYED = {
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "erase-app-idempotency-secret-0123456789",
  AGBOSS_SQLITE_TEST_ANONYMISATION: "erase-app-anonymisation-secret-0123456789",
};

const applications = [
  ["in memory", testWith(CheckoutApplication, { storage: "listed" })],
  ["on SQLite", testWith(SqliteCheckoutApplication, { storage: "listed" })],
] as const;

describe.each(applications)(
  "#1471: an actor request through the application (%s)",
  (_name, test) => {
    test("anonymises under the application's key, and the stores keep the id out afterwards", async ({
      app,
    }) => {
      const report = await app.eraseData({ actorId: ACTOR });
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.selector.actorPseudonym).toMatch(/^anon:[0-9a-f]{32}$/);
      const pauses = app.resolve(PausedExecutionRepository);
      await pauses.findOrCreateByStepKey({
        ...pauseOf("p-after", "run-1:s:1:after"),
        assignees: [ACTOR, "emp-8"],
        status: PauseStatus.Pending,
      });
      const kept = await pauses.findByTenantIdAndPauseId("default", "p-after");
      expect(kept?.assignees).toStrictEqual([report.selector.actorPseudonym, "emp-8"]);
    });
  },
);

describe("#1471: the key of an application whose storage names no database", () => {
  const instanceKey = { key: "instance-key", isInstanceKey: true } as const;
  const named = { key: "pii-key", previousKey: "old-key", isInstanceKey: false } as const;

  test_(
    "is the application's PII key and the one it rotates from, or none when that key is the instance's own",
    () => {
      const ring = actorKeyringOf({ name: "app", storage: {} }, {}, named);
      expect(ring?.keyChecks()).toHaveLength(2);
      expect(actorKeyringOf({ name: "app", storage: {} }, {}, instanceKey)).toBeUndefined();
      expect(actorKeyringOf({ name: "app", storage: undefined }, {}, instanceKey)).toBeUndefined();
    },
  );
});

describe("#1471: the stores an actor key is told to", () => {
  test_(
    "are the ones that guard their writes with it, and a store that does not is left alone",
    () => {
      const clock = new VirtualClock();
      const database = new InMemoryDatabase();
      const ring = new ActorKeyring({ key: "bound-key" });
      const told: (ActorKeyring | undefined)[] = [];
      const records = new InMemoryExecutionRecordRepository(clock, randomIdGenerator, database);
      const pausedExecutions = new InMemoryPausedExecutionRepository(database);
      const executionHistory = new InMemoryExecutionHistoryRepository(database);
      const unbound = Object.create(
        InMemoryExecutionHistoryRepository.prototype,
      ) as InMemoryExecutionHistoryRepository;
      Object.defineProperty(unbound, "bindActorKeyring", { value: undefined });
      const outboundCalls = asFixture<OutboundCallRepository>({
        bindActorKeyring: (keyring: ActorKeyring | undefined) => told.push(keyring),
      });
      boundActorKeyring(
        { records, pausedExecutions, executionHistory: unbound, outboundCalls },
        ring,
      );
      expect(database.actors.keyring).toBe(ring);
      boundActorKeyring({ records, pausedExecutions, executionHistory, outboundCalls }, undefined);
      expect(database.actors.keyring).toBeUndefined();
      expect(told).toEqual([ring, undefined]);
    },
  );
});

describe("#1471: the knowledge bases of the application", () => {
  const test = testWith(RefundDeskApplication, { storage: "listed" });

  test("are named to the engine with their class, so a tenant's erasure refuses one that cannot delete", async ({
    app,
  }) => {
    await app.ready();
    await expect(app.eraseData({})).rejects.toThrow(
      "the knowledge base policies (Policies) holds passages for this selector and cannot delete them: it has no deleteScope",
    );
    await expect(app.eraseData({ threadId: "t-1" })).resolves.toMatchObject({
      status: EraseStatus.Completed,
    });
  });
});

describe("#1471: the recovery sweep finishes what nobody runs", () => {
  const test = testWith(CheckoutApplication, { storage: "listed" });

  test("takes an unfinished request after its runner's lease is over, and asks for no job while there is none", async ({
    app,
  }) => {
    await app.ready();
    await app.clock.advance("2m");
    const leases = app.resolve(ExecutionLeaseRepository);
    const job = await leases.openErasure({
      jobId: "left-behind",
      selector: { kind: ErasureKind.Tenant, tenantId: "default" },
      options: "{}",
    });
    await app.clock.advance("2m");
    expect((await app.erasureStatus(job.jobId))?.status).toBe(EraseStatus.Completed);
  });
});

describe("#1471: the key of an actor request, by what the application names", () => {
  const env = (over: Record<string, string | undefined>) => ({
    AGBOSS_SQLITE_TEST_PATH: process.env.AGBOSS_SQLITE_TEST_PATH,
    ...KEYED,
    ...over,
  });

  test_(
    "the storage's own anonymisationSecret is the key, and a request runs under it",
    async () => {
      const app = await createAppWith(SqliteActorApplication, {
        registersBuild: true,
        processEnv: env({}),
      });
      try {
        const report = await app.eraseData({ actorId: ACTOR });
        expect(report.status).toBe(EraseStatus.Completed);
      } finally {
        await app.close();
      }
    },
  );

  test_(
    "a named secret with no value fails the start, naming the variable and not a secret",
    async () => {
      for (const value of ["", undefined] as const)
        await expect(
          createAppWith(SqliteActorApplication, {
            registersBuild: true,
            processEnv: env({ AGBOSS_SQLITE_TEST_ANONYMISATION: value ?? "" }),
          }),
        ).rejects.toThrow(
          "sqlite-actor-application: @DatabaseStorage({ anonymisationSecret }) has no value — AGBOSS_SQLITE_TEST_ANONYMISATION is not set",
        );
    },
  );

  test_(
    "operatorCallsOf rejects experiments calls when no experiments are remembered on the app",
    async () => {
      const app = await createAppWith(SqliteActorApplication, {
        registersBuild: true,
        processEnv: env({}),
      });
      try {
        const bareApp = {};
        const calls = operatorCallsOf(
          { stores: {} } as never,
          () => Promise.reject(new Error("unused")),
          () => Promise.reject(new Error("unused")),
          () => bareApp as never,
          [],
        );
        await expect(calls.experiments.list({ limit: 1 })).rejects.toMatchObject({
          code: "experiment.no-instance",
        });
      } finally {
        await app.close();
      }
    },
  );
});

import { it as test_ } from "vitest";
import { operatorCallsOf } from "../../src/application/operator-calls.js";
