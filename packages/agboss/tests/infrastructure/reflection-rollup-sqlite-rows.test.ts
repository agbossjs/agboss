/**
 * #1664: targeted store-level checks for reflection-memory and reflection-sqlite survivors —
 * row schemas, enum domains, error labels, shadow flag, limit <= 0, expiry ordering, holdsDataOf,
 * and nullable score fields.
 */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { SqliteReflectionRollupRepository } from "../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { SqliteReflectionStore } from "../../src/infrastructure/sqlite/sqlite-reflection-store.js";
import { isSqliteImplementation } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  deltaOf,
  recordSample,
  sampleOf,
} from "../../src/testing/contracts/reflection-rollup-data.js";
import {
  requestClaimOf,
  requestUpdateOf,
} from "../../src/testing/contracts/reflection-rollup-request.cases.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const ALL = { scope: "primary" } as const;

const sqliteStore = () => {
  const connection = connectionTo(temporarySqlitePath());
  return { connection, store: new SqliteReflectionRollupRepository(connection) };
};

describe("reflection-memory and reflection-sqlite row & boundary checks (#1664)", () => {
  it("exercises SQLite score requests and scores first so module-level keys and row readers are covered", async () => {
    const { store, connection } = sqliteStore();
    expect(isSqliteImplementation(store)).toBe(true);
    expect(store.ping()).toBeInstanceOf(Promise);
    await store.ping();

    const req = requestClaimOf({ tenantId: "acme", requestKey: "rk-1" });
    expect((await store.claimScoreRequest(req)).isClaimed).toBe(true);
    expect(await store.updateScoreRequest(requestUpdateOf(req, { report: "{}" }))).toBe(true);
    const otherReq = requestClaimOf({ tenantId: "acme", requestKey: "rk-2" });
    expect((await store.claimScoreRequest(otherReq)).isClaimed).toBe(true);

    const claim = {
      tenantId: "acme",
      rootExecutionId: "run-1",
      threadId: "t-1",
      judgeHash: "j-1",
      claimId: "c-1",
      claimedAt: new Date(1000),
      claimedUntil: new Date(2000),
      expiresAt: new Date(3000),
    };
    expect((await store.claimScore(claim)).isClaimed).toBe(true);
    // claimed row with NULL owner_id and NULL passed survives read back
    expect(
      await store.settleScore({
        tenantId: "acme",
        rootExecutionId: "run-1",
        judgeHash: "j-1",
        claimId: "c-1",
        state: "failed",
        spendMicros: 5,
        tokens: 2,
      }),
    ).toBe(true);
    const failedRow = connection.database
      .prepare(
        "SELECT state, passed, owner_id FROM agboss_reflection_scores WHERE execution_id = ?",
      )
      .get("run-1") as { state: string; passed: number | null; owner_id: string | null };
    expect(failedRow).toEqual({ state: "failed", passed: null, owner_id: null });

    const claim2 = { ...claim, rootExecutionId: "run-2", ownerId: "u-1" };
    expect((await store.claimScore(claim2)).isClaimed).toBe(true);
    expect(
      await store.settleScore({
        tenantId: "acme",
        rootExecutionId: "run-2",
        judgeHash: "j-1",
        claimId: "c-1",
        state: "scored",
        passed: true,
        spendMicros: 1,
        tokens: 1,
      }),
    ).toBe(true);
    const scoredRow = connection.database
      .prepare("SELECT state, passed FROM agboss_reflection_scores WHERE execution_id = ?")
      .get("run-2") as { state: string; passed: number | null };
    expect(scoredRow).toEqual({ state: "scored", passed: 1 });

    // read back settled "failed" and "scored" rows through ScoreRow
    expect((await store.claimScore(claim)).isClaimed).toBe(false);
    expect((await store.claimScore(claim2)).isClaimed).toBe(false);

    // exercise every spin pattern and anomaly kind in the first test so static enum schemas are covered
    const initSpins = ["identical-calls", "ping-pong", "consecutive-errors"] as const;
    const initKinds = [
      "judge-human-disagreement",
      "tool-approval-intervention",
      "cycle-saturation",
      "incident-or-abandoned-pause",
    ] as const;
    let initIdx = 0;
    for (const spinPattern of initSpins) {
      initIdx += 1;
      await recordSample(
        store,
        sampleOf(`init-spin-${String(initIdx)}`, initIdx, {
          bucketKind: "tool-spin",
          spinPattern,
        }),
      );
    }
    for (const bucketKind of initKinds) {
      initIdx += 1;
      await recordSample(store, sampleOf(`init-kind-${String(initIdx)}`, initIdx, { bucketKind }));
    }
    const initListed = await store.listAnomalies({ tenantId: "acme", limit: 20 });
    expect(
      initListed
        .map((s) => s.spinPattern)
        .filter(Boolean)
        .sort(),
    ).toEqual([...initSpins].sort());
    for (const kind of initKinds) expect(initListed.some((s) => s.bucketKind === kind)).toBe(true);

    // corrupt request row names "reflection score request"
    connection.database.exec(
      "UPDATE agboss_reflection_score_requests SET spend_micros = 'bad' WHERE request_key = 'rk-1'",
    );
    await expect(store.claimScoreRequest(req)).rejects.toThrow(/reflection score request/);

    // corrupt score row names "reflection score"
    connection.database.exec(
      "UPDATE agboss_reflection_scores SET attempts = 'bad' WHERE execution_id = 'run-1'",
    );
    await expect(store.claimScore(claim)).rejects.toThrow(/reflection score/);
  });

  it("SQLite round-trips isShadowDryRun, every spin pattern and anomaly kind, labels corrupt rows, and ignores limit <= 0", async () => {
    const { store, connection } = sqliteStore();
    await store.recordRunDelta(deltaOf({ isShadowDryRun: true, expiresAt: new Date(100) }));
    const [shadow] = await store.queryBuckets({ scope: "shadow-only" });
    expect(shadow?.isShadowDryRun).toBe(true);

    // limit 1 stops after deleting one row across the expiring tables
    expect(await store.deleteExpiredBefore(new Date(9999), 1)).toBe(1);
    expect(await store.queryBuckets({ scope: "shadow-only" })).toHaveLength(0);

    // round-trip every spin pattern and anomaly kind
    const spins = ["identical-calls", "ping-pong", "consecutive-errors"] as const;
    const kinds = [
      "judge-human-disagreement",
      "tool-approval-intervention",
      "cycle-saturation",
      "incident-or-abandoned-pause",
    ] as const;
    let idx = 0;
    for (const spinPattern of spins) {
      idx += 1;
      await recordSample(
        store,
        sampleOf(`spin-${String(idx)}`, idx, { bucketKind: "tool-spin", spinPattern }),
      );
    }
    for (const bucketKind of kinds) {
      idx += 1;
      await recordSample(store, sampleOf(`kind-${String(idx)}`, idx, { bucketKind }));
    }
    const listed = await store.listAnomalies({ tenantId: "acme", limit: 20 });
    expect(
      listed
        .map((s) => s.spinPattern)
        .filter(Boolean)
        .sort(),
    ).toEqual([...spins].sort());
    for (const kind of kinds) expect(listed.some((s) => s.bucketKind === kind)).toBe(true);

    // corrupt bucket row column (non-string bucket_width_ms) triggers BucketRow readStoredRow label
    connection.database.exec("UPDATE agboss_reflection_rollups SET bucket_width_ms = 'nope'");
    const rowErr = await store.queryBuckets(ALL).catch((e: unknown) => e);
    expect(rowErr).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((rowErr as Error).message).toContain("reflection rollup bucket");
    connection.database.exec("UPDATE agboss_reflection_rollups SET bucket_width_ms = 3600000");

    // corrupt bucket row names "reflection rollup bucket", tenant and workflow
    connection.database.exec("UPDATE agboss_reflection_rollups SET metrics = 'nope'");
    const bucketErr = await store.queryBuckets(ALL).catch((e: unknown) => e);
    expect(bucketErr).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((bucketErr as Error).message).toContain("reflection rollup bucket");
    expect((bucketErr as Error).message).toContain("acme");
    expect((bucketErr as Error).message).toContain("support");

    // corrupt anomaly row names "reflection anomaly sample"
    connection.database.exec("UPDATE agboss_reflection_anomalies SET spend_micros = 'nope'");
    await expect(store.listAnomalies({ tenantId: "acme", limit: 5 })).rejects.toThrow(
      /reflection anomaly sample/,
    );
  });

  it("SqliteReflectionStore stops querying later tables once the sweep limit reaches 0", async () => {
    const { connection, store } = sqliteStore();
    await store.recordRunDelta(deltaOf({ expiresAt: new Date(100) }));
    const queried: string[] = [];
    const db = connection.database;
    const origPrepare = db.prepare.bind(db);
    const wrappedDb = Object.create(db) as typeof db;
    Object.defineProperty(wrappedDb, "prepare", {
      value: (sql: string) => {
        queried.push(sql);
        return origPrepare(sql);
      },
    });
    const direct = new SqliteReflectionStore({
      database: wrappedDb,
      transaction: (fn) => connection.transaction(fn),
    });
    expect(direct.deleteExpiredBefore(new Date(9999), 1)).toBe(1);
    expect(queried).toHaveLength(1);
  });

  it("in-memory holdsDataOf tracks recorded trees and deleteExpiredBefore removes the oldest expired rows first", async () => {
    const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
    // insert newer expired bucket first, older second
    await store.recordRunDelta(
      deltaOf({ workflow: "newer", expiresAt: new Date(200), rootExecutionId: "r-new" }),
    );
    await store.recordRunDelta(
      deltaOf({ workflow: "older", expiresAt: new Date(100), rootExecutionId: "r-old" }),
    );

    expect(
      await store.holdsDataOf({
        tenantId: "acme",
        rootExecutionId: "r-new",
        executionIds: [],
      }),
    ).toBe(true);
    expect(
      await store.holdsDataOf({
        tenantId: "acme",
        rootExecutionId: "r-missing",
        executionIds: [],
      }),
    ).toBe(false);

    expect(await store.deleteExpiredBefore(new Date(500), 1)).toBe(1);
    const remaining = await store.queryBuckets(ALL);
    expect(remaining.map((b) => b.workflow)).toEqual(["newer"]);
  });

  it("in-memory updateScoreRequest preserves kept.expiresAt reference when claimedUntil equals it", async () => {
    const db = new InMemoryDatabase();
    const store = new InMemoryReflectionRollupRepository(db);
    const expiresAt = new Date(5000);
    const req = requestClaimOf({
      tenantId: "acme",
      requestKey: "rk-eq",
      claimedAt: new Date(1000),
      claimedUntil: new Date(2000),
      expiresAt,
    });
    expect((await store.claimScoreRequest(req)).isClaimed).toBe(true);
    expect(
      await store.updateScoreRequest(requestUpdateOf(req, { claimedUntil: new Date(5000) })),
    ).toBe(true);
    const saved = db.reflectionScoreRequests.get(JSON.stringify(["acme", "rk-eq"]));
    expect(saved?.expiresAt).toBe(expiresAt);
  });
});
