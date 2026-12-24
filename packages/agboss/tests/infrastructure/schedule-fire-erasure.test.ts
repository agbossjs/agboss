/**
 * #1615 (ADR-0037): the ledger row of a fire goes with the tree it started, on the in-memory and the SQLite store: an erasure
 * of the tree's owner or thread reaches it by the tree's root, a tenant's by the tenant, and the report counts it.
 */
import { describe, expect, it } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../src/infrastructure/in-memory-schedule.repository.js";
import type { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteScheduleRepository } from "../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  claimAt,
  definitionOf,
} from "../../src/testing/contracts/schedule-data.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface Stack {
  readonly leases: ExecutionLeaseRepository;
  readonly schedules: ScheduleRepository;
}

const context = applicationContextOf({
  ...{ name: "schedule-fire-erasure", version: "1.0.0", instanceId: "i-1" },
  ...{ startedAt: new Date(0), profiles: ["test"] },
});

function inMemoryStack(): Stack {
  const clock = new VirtualClock(at(0));
  const database = new InMemoryDatabase();
  return {
    leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), context, database),
    schedules: new InMemoryScheduleRepository(database, clock),
  };
}

function sqliteStack(): Stack {
  const clock = new VirtualClock(at(0));
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    leases: new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(clock),
      applicationOn(path),
    ),
    schedules: new SqliteScheduleRepository(connection, clock),
  };
}

const TENANT = "t-1";

/** Two schedules of one tenant, each with one fire: a tree of `u-1` in `th-1`, and one of `u-2` in `th-2`. */
async function fired({ leases, schedules }: Stack): Promise<void> {
  await schedules.declare(APPLICATION, [
    definitionOf({ schedule: "schedule-1" }),
    definitionOf({ schedule: "schedule-2" }),
  ]);
  for (const { claim, record } of await schedules.claimDue(APPLICATION, claimAt(at(0)))) {
    const no = record.schedule.slice(-1);
    const executionId = `e-${no}`;
    await leases.claimExecutionId({
      ...{ executionId, tenantId: TENANT, ownerId: `u-${no}`, threadId: `th-${no}` },
    });
    await schedules.commitEvaluation(claim, {
      nextFireAt: at(1),
      activeExecutionId: executionId,
      bufferedSlotAt: undefined,
      fired: { slotAt: at(0), executionId, firedAt: at(0) },
    });
  }
}

const SCOPES: readonly (readonly [string, ErasureScope, number])[] = [
  ["its owner", { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "u-1" }, 1],
  ["its thread", { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "th-1" }, 1],
  ["its tenant", { kind: ErasureKind.Tenant, tenantId: TENANT }, 2],
];

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
])("#1615: the %s ledger of the fires and an erasure", (_, stackOf) => {
  it.each(SCOPES)(
    "a fire goes with its tree, erased by %s, and is counted",
    async (_name, scope, gone) => {
      const stack = stackOf();
      await fired(stack);

      const done = await stack.schedules.eraseData({
        scope,
        keys: () => keysOf({ leases: stack.leases }, scope),
      });

      expect(done.erased).toMatchObject({ agboss_schedule_fires: gone });
      expect(done.notSelected).not.toContain("agboss_schedule_fires");
      expect(await stack.schedules.deleteFiresBefore(APPLICATION, at(1))).toBe(2 - gone);
    },
  );
});
