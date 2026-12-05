/**
 * #1471 (D25, pauses shards) — a pause opened after its tree was erased is refused by the store inside its own write:
 * `ExecutionError.Erased` naming the writer, nothing stored; the pause of a live tree, and of another tree, opens.
 */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import type { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import type { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqlitePausedExecutionRepository } from "../../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { pauseOf } from "../../../src/testing/contracts/paused-execution-data.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const context = () =>
  applicationContextOf({
    name: "a",
    version: "1.0.0",
    instanceId: "i",
    startedAt: new Date(0),
    profiles: ["test"],
  });

interface World {
  readonly leases: ExecutionLeaseRepository;
  readonly pauses: PausedExecutionRepository;
}

const worlds: readonly (readonly [string, () => World])[] = [
  [
    "in memory",
    () => {
      const database = new InMemoryDatabase();
      return {
        leases: new InMemoryExecutionLeaseRepository(
          storeClockOf(new VirtualClock()),
          context(),
          database,
        ),
        pauses: new InMemoryPausedExecutionRepository(database),
      };
    },
  ],
  [
    "SQLite",
    () => {
      const connection = connectionTo(temporarySqlitePath());
      const clock = new VirtualClock();
      return {
        leases: new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), context()),
        pauses: new SqlitePausedExecutionRepository(connection, clock),
      };
    },
  ],
];

describe.each(worlds)("#1471 D25: a pause of an erased tree on the %s store", (_name, make) => {
  const pause = (id: string, root: string, tenantId = "default") => ({
    ...pauseOf(id, `${root}:${id}:1:call-1`),
    tenantId,
    rootExecutionId: root,
  });

  it("is refused as erased, naming the writer, and nothing is stored", async () => {
    const { leases, pauses } = make();
    await leases.markErased({ tenantId: "default", rootExecutionId: "root-a" });
    const refused = await pauses
      .findOrCreateByStepKey(pause("p-1", "root-a"))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExecutionError.Erased);
    expect(refused).toMatchObject({
      details: {
        scopeKey: "write",
        tenantId: "default",
        rootExecutionId: "root-a",
        effect: "openPause",
      },
    });
    expect(await pauses.findByTenantIdAndPauseId("default", "p-1")).toBeUndefined();
  });

  it("a live tree, another tree and another tenant's tree of the same root id open their pauses", async () => {
    const { leases, pauses } = make();
    await leases.markErased({ tenantId: "default", rootExecutionId: "root-a" });
    for (const [id, root, tenantId] of [
      ["p-2", "root-b", "default"],
      ["p-3", "root-a", "other"],
    ] as const)
      expect((await pauses.findOrCreateByStepKey(pause(id, root, tenantId))).pauseId).toBe(id);
    expect((await pauses.findByTenantIdAndPauseId("default", "p-2"))?.pauseId).toBe("p-2");
  });
});
