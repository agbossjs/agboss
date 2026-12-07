/** #1356: the fenced effect store on SQLite: the rotation's previous row, and the fence and cancel read again after the work. */
import { EffectErasedError } from "../../../src/core/erasure-errors.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import { IdempotencyRunStatus } from "../../../src/infrastructure/fenced-effect.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteFencedEffectRepository } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import { businessKeyOf, keyOf } from "../../../src/testing/contracts/fenced-effect-data.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { hours } from "../../../src/units/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

async function stores() {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  const effects = new SqliteFencedEffectRepository(connection, storeClockOf(clock));
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    applicationContextOf({
      name: "mutation-1356",
      version: "1.0.0",
      instanceId: "instance-1",
      startedAt: clock.now(),
      profiles: ["test"],
    }),
  );
  const lease = await leases.acquire("default", "execution-1", hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return { clock, connection, effects, lease };
}

describe("#1356: the row a rotation of the idempotency secret left", () => {
  it("a key under a new business key replays the result stored under its previous one", async () => {
    const { effects, lease } = await stores();
    const old = effectKeyForTesting(businessKeyOf(lease), { businessKey: "old-digest" });
    await effects.runOnce(old, () => "first");

    const rotated = effectKeyForTesting(businessKeyOf(lease), {
      businessKey: "new-digest",
      previousBusinessKey: "old-digest",
    });
    let runs = 0;
    const outcome = await effects.runOnce(rotated, () => {
      runs += 1;
      return "second";
    });

    expect(outcome).toMatchObject({ status: IdempotencyRunStatus.Replayed, result: "first" });
    expect(runs).toBe(0);
  });

  it("its own row wins over the previous one", async () => {
    const { effects, lease } = await stores();
    await effects.runOnce(
      effectKeyForTesting(businessKeyOf(lease), { businessKey: "old-digest" }),
      () => "old result",
    );
    await effects.runOnce(
      effectKeyForTesting(businessKeyOf(lease), { businessKey: "new-digest" }),
      () => "new result",
    );

    const outcome = await effects.runOnce(
      effectKeyForTesting(businessKeyOf(lease), {
        businessKey: "new-digest",
        previousBusinessKey: "old-digest",
      }),
      () => "never",
    );

    expect(outcome).toMatchObject({ status: IdempotencyRunStatus.Replayed, result: "new result" });
  });

  it("a key with no row of its own and no previous business key runs its work", async () => {
    const { effects, lease } = await stores();
    await effects.runOnce(
      effectKeyForTesting(businessKeyOf(lease), { businessKey: "other" }),
      () => "other result",
    );

    const outcome = await effects.runOnce(businessKeyOf(lease), () => "fresh");

    expect(outcome).toMatchObject({ status: IdempotencyRunStatus.Ran, result: "fresh" });
  });

  it("a key with a previous business key that left no row runs its work", async () => {
    const { effects, lease } = await stores();

    const outcome = await effects.runOnce(
      effectKeyForTesting(businessKeyOf(lease), { previousBusinessKey: "never-stored" }),
      () => "fresh",
    );

    expect(outcome).toMatchObject({ status: IdempotencyRunStatus.Ran, result: "fresh" });
  });
});

describe("#1356: the fence and the cancel are read again after the work", () => {
  it("a lease that expired while the work ran writes no result", async () => {
    const { clock, connection, effects, lease } = await stores();

    const call = effects.runOnce(keyOf(lease), async () => {
      await clock.advance(hours(2));
      return "late";
    });

    await expect(call).rejects.toBeInstanceOf(ExecutionError.Fenced);
    expect(connection.database.prepare("SELECT * FROM fenced_effect_results").all()).toEqual([]);
  });

  it("a cancel that arrived while the work ran writes no result", async () => {
    const { connection, effects, lease } = await stores();

    const call = effects.runOnce(keyOf(lease), async () => {
      await Promise.resolve();
      connection
        .requireTransaction()
        .prepare(
          `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, cancel_requested_at)
           SELECT tenant_id, root_execution_id, 1 FROM execution_leases`,
        )
        .run();
      return "late";
    });

    await expect(call).rejects.toBeInstanceOf(ExecutionError.CancelFenced);
    expect(connection.database.prepare("SELECT * FROM fenced_effect_results").all()).toEqual([]);
  });
});

describe("#1471: a tombstoned row on SQLite refuses replay fail-closed", () => {
  it("a step's effect tombstoned by eraseData is refused as erased without running the work", async () => {
    const { effects, lease } = await stores();
    const key = effectKeyForTesting(keyOf(lease), { threadId: "t-1" });
    await effects.runOnce(key, () => ({ receipt: "r-1" }));

    const erased = await effects.eraseData({
      scope: { kind: ErasureKind.Thread, tenantId: "default", threadId: "t-1" },
      keys: () => Promise.resolve({ roots: [], threads: ["t-1"] }),
    });
    expect(erased.tombstoned.fenced_effect_results).toBe(1);

    let ran = 0;
    await expect(
      effects.runOnce(key, () => {
        ran += 1;
        return { receipt: "r-2" };
      }),
    ).rejects.toBeInstanceOf(EffectErasedError);
    expect(ran).toBe(0);
  });

  it.each([
    ["erased = 1 with result kept", "step", "UPDATE fenced_effect_results SET erased = 1"],
    ["result = NULL alone", "step", "UPDATE fenced_effect_results SET result = NULL"],
    ["facts = NULL alone", "business", "UPDATE fenced_effect_business_results SET facts = NULL"],
  ] as const)("%s refuses replay with EffectErasedError", async (_case, kind, sql) => {
    const { connection, effects, lease } = await stores();
    const stored = kind === "step" ? keyOf(lease) : businessKeyOf(lease, "fingerprint-a");
    await effects.runOnce(stored, () => "first");
    connection.database.exec(sql);

    const replayKey = kind === "step" ? stored : businessKeyOf(lease, "fingerprint-b");
    let ran = 0;
    await expect(
      effects.runOnce(replayKey, () => {
        ran += 1;
        return "second";
      }),
    ).rejects.toBeInstanceOf(EffectErasedError);
    expect(ran).toBe(0);
  });
});
