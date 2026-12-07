import { EffectErasedError } from "../../src/core/erasure-errors.js";
/**
 * #1471 (ADR-0037) — the payload tombstone of the fenced effects and the outbound calls, on the in-memory and
 * the SQLite stores: the key and the mark stay (no double charge for a replayed business key), every payload goes,
 * a replay of the key is refused as erased BEFORE its fingerprint is compared, and another owner's rows are
 * untouched.
 */
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind, type ErasableStore } from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import type { FencedEffectRepository } from "../../src/infrastructure/fenced-effect.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteFencedEffectRepository } from "../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { businessKeyOf, keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../src/testing/contracts/outbound-call-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface Backend {
  readonly leases: ExecutionLeaseRepository;
  readonly effects: FencedEffectRepository & ErasableStore;
  readonly calls: OutboundCallRepository & ErasableStore;
}

const context = () =>
  applicationContextOf({
    name: "tombstone-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

function inMemory(): Backend {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), context(), database);
  return {
    leases,
    effects: new InMemoryFencedEffectRepository(storeClockOf(clock), database, leases),
    calls: new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases),
  };
}

function sqlite(): Backend {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  return {
    leases: new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), context()),
    effects: new SqliteFencedEffectRepository(connection, storeClockOf(clock)),
    calls: new SqliteOutboundCallRepository(connection, storeClockOf(clock)),
  };
}

/** A tree of `owner` and `thread`, its id claimed with them and its lease taken. */
async function tree(backend: Backend, id: string, owner: string, thread: string) {
  await backend.leases.claimExecutionId({
    executionId: id,
    tenantId: "default",
    ownerId: owner,
    threadId: thread,
  });
  const lease = await leaseOf(backend, id);
  return { lease, scoped: { ownerId: owner, threadId: thread, rootExecutionId: id } };
}

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("#1471: the tombstones of the fenced effects and the outbound calls — %s", (_name, make) => {
  it("the key stays and its payload goes: a replay is refused as erased, whatever its fingerprint", async () => {
    const backend = make();
    const mine = await tree(backend, "execution-1", "u-1", "t-1");
    const key = effectKeyForTesting(businessKeyOf(mine.lease, "fingerprint-a"), mine.scoped);
    await backend.effects.runOnce(key, () => ({ receipt: "card 4242" }));
    const scope = { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" } as const;
    const keys = async () => ({ roots: ["execution-1"], threads: ["t-1"] });

    await backend.leases.markErased({ tenantId: "default", rootExecutionId: "execution-1" });
    const done = await backend.effects.eraseData({ scope, keys });
    expect(Object.values(done.tombstoned).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);

    // another tree's step under the same business key, with ANOTHER fingerprint: erased, not a conflict
    const other = await tree(backend, "execution-2", "u-2", "t-2");
    let ran = 0;
    await expect(
      backend.effects.runOnce(
        effectKeyForTesting(businessKeyOf(other.lease, "another-fingerprint"), other.scoped),
        () => {
          ran += 1;
          return { receipt: "again" };
        },
      ),
    ).rejects.toBeInstanceOf(EffectErasedError);
    expect(ran).toBe(0);
  });

  it("another owner's effect keeps its result and replays", async () => {
    const backend = make();
    const mine = await tree(backend, "execution-1", "u-1", "t-1");
    const theirs = await tree(backend, "execution-2", "u-2", "t-2");
    await backend.effects.runOnce(
      effectKeyForTesting(keyOf(mine.lease, "charge"), mine.scoped),
      () => ({ receipt: "mine" }),
    );
    const kept = effectKeyForTesting(keyOf(theirs.lease, "charge"), theirs.scoped);
    await backend.effects.runOnce(kept, () => ({ receipt: "theirs" }));

    await backend.leases.markErased({ tenantId: "default", rootExecutionId: "execution-1" });
    await backend.effects.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" },
      keys: async () => ({ roots: ["execution-1"], threads: ["t-1"] }),
    });

    const replay = await backend.effects.runOnce(kept, () => ({ receipt: "never" }));
    expect(replay.result).toStrictEqual({ receipt: "theirs" });
  });

  it("an outbound call keeps its key, status and attempt and loses its request, result and failure text", async () => {
    const backend = make();
    const mine = await tree(backend, "execution-1", "u-1", "t-1");
    const done = effectKeyForTesting(keyOf(mine.lease, "done"), mine.scoped);
    const failed = effectKeyForTesting(keyOf(mine.lease, "failed"), mine.scoped);
    await backend.calls.saveIfAbsent(done, intentOf(done, { request: '{"card":"4242"}' }));
    await backend.calls.markCompleted(done, "owner-1", '{"receipt":"r-9"}', null);
    await backend.calls.saveIfAbsent(failed, intentOf(failed));
    await backend.calls.markFailed(
      failed,
      "owner-1",
      { name: "Error", code: "declined", message: "card 4242 declined" },
      null,
    );

    await backend.leases.markErased({ tenantId: "default", rootExecutionId: "execution-1" });
    const result = await backend.calls.eraseData({
      scope: { kind: ErasureKind.Thread, tenantId: "default", threadId: "t-1" },
      keys: async () => ({ roots: ["execution-1"], threads: ["t-1"] }),
    });
    expect(result.tombstoned.outbound_calls).toBe(2);

    // the tree's rows are read by tree (the erased tree's key is refused), as a sweep or an audit does
    const rows = await backend.calls.findAllByTenantIdAndRootExecutionId("default", "execution-1");
    expect(rows.map((row) => row.status).sort()).toStrictEqual([
      OutboundCallStatus.Completed,
      OutboundCallStatus.Failed,
    ]);
    const text = JSON.stringify(rows);
    for (const gone of ["4242", "r-9", "card 4242 declined"]) expect(text).not.toContain(gone);
    expect(rows.every((row) => row.idempotencyKey !== "" && row.attemptOwner !== "")).toBe(true);
  });

  it("a look at a tombstoned call's key, as a replay's first step, is refused as erased", async () => {
    const backend = make();
    const mine = await tree(backend, "execution-1", "u-1", "t-1");
    const done = effectKeyForTesting(keyOf(mine.lease, "done"), mine.scoped);
    await backend.calls.saveIfAbsent(done, intentOf(done, { request: '{"card":"4242"}' }));
    await backend.calls.markCompleted(done, "owner-1", '{"receipt":"r-9"}', null);
    await backend.calls.eraseData({
      scope: { kind: ErasureKind.Thread, tenantId: "default", threadId: "t-1" },
      keys: async () => ({ roots: ["execution-1"], threads: ["t-1"] }),
    });
    await expect(backend.calls.findByKey(done)).rejects.toBeInstanceOf(EffectErasedError);
  });

  it("a second erasure does nothing new", async () => {
    const backend = make();
    const mine = await tree(backend, "execution-1", "u-1", "t-1");
    await backend.effects.runOnce(
      effectKeyForTesting(keyOf(mine.lease, "charge"), mine.scoped),
      () => ({ receipt: "mine" }),
    );
    await backend.leases.markErased({ tenantId: "default", rootExecutionId: "execution-1" });
    const target = {
      scope: { kind: ErasureKind.Tenant, tenantId: "default" } as const,
      keys: async () => ({ roots: ["execution-1"], threads: ["t-1"] }),
    };
    await backend.effects.eraseData(target);
    const again = await backend.effects.eraseData(target);
    expect(Object.keys(again.erased)).toStrictEqual([]);
  });
});
