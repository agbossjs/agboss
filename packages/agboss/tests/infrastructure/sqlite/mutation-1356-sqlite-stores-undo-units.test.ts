/** #1356, #1621, #1689: unit tests killing remaining survivors in `sqlite-stores` (`sqlite-effect-undo`, `sqlite-fenced-effect-replay`, `sqlite-fenced-effect`, `sqlite-execution-lease`, `sqlite-undo-columns`). */
import { describe, expect, it, vi } from "vitest";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { EffectUndoState, Reliance } from "../../../src/infrastructure/effect-undo.js";
import { readFencedUndoState } from "../../../src/infrastructure/effect-undo-read.js";
import {
  markedCall,
  reliedCall,
  reliedEffect,
} from "../../../src/infrastructure/sqlite/sqlite-effect-undo.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { sqliteUndoStateOf } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect-replay.js";
import { SqliteFencedEffectRepository } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { insertedFor } from "../../../src/infrastructure/sqlite/sqlite-outbound-call-write.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { undoFactsIn } from "../../../src/infrastructure/sqlite/sqlite-undo-columns.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import { days, seconds } from "../../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";

const NOW = new Date("2026-01-05T10:00:00.000Z");
const CLOCK = new StoreClock(StoreTimeSource.Test, { now: () => NOW });
const APP = applicationContextOf({
  name: "test",
  version: "1.0.0",
  instanceId: "inst-1",
  startedAt: NOW,
});

const bizKey = (overrides: Record<string, unknown> = {}) =>
  effectKeyForTesting(
    {
      scopeKey: "t:root-1",
      tenantId: "t",
      leaseExecutionId: "root-1",
      rootExecutionId: "root-1",
      token: 1,
      idempotencyKey: "root-1:step:1",
      name: "charge",
      businessKey: "biz-1",
      withoutFingerprint: true,
    },
    overrides,
  );

describe("#1621: sqlite-stores undo, replay, mark raising and unreadable errors", () => {
  it("undoFactsIn names 'effect undo mark' in its StoreError.UnreadableRecord refusal", () => {
    expect(() => undoFactsIn({ undo_state: "bogus" })).toThrow(StoreError.UnreadableRecord);
    expect(() => undoFactsIn({ undo_state: "bogus" })).toThrow("effect undo mark");
  });

  it("sqliteUndoStateOf and registered fenced undo reader return undefined when absent, Begun when cleared, and stored state otherwise", async () => {
    const conn = connectionTo(temporarySqlitePath());
    const leases = new SqliteExecutionLeaseRepository(conn, CLOCK, APP);
    const effects = new SqliteFencedEffectRepository(conn, CLOCK);
    const lease = await leases.acquire("t", "root-1", seconds(30));
    if (lease === undefined) throw new Error("expected lease");
    const key = bizKey({ token: lease.token });

    expect(await readFencedUndoState(effects, key)).toBeUndefined();
    expect(await sqliteUndoStateOf(conn.database, key)).toBeUndefined();

    await effects.runOnce(key, () => Promise.resolve({ ok: true }));
    expect(await readFencedUndoState(effects, key)).toEqual({
      undoState: undefined,
      makerId: undefined,
      reliedBy: undefined,
    });

    conn.database
      .prepare(
        "UPDATE fenced_effect_business_results SET result = '' WHERE tenant_id = ? AND business_key = ?",
      )
      .run("t", "biz-1");
    expect(await sqliteUndoStateOf(conn.database, key)).toEqual({
      undoState: EffectUndoState.Begun,
      makerId: undefined,
      reliedBy: undefined,
    });
    // cleared effect is treated as isCleared -> reliedEffect answers Undone
    expect(
      reliedEffect(
        conn.database,
        bizKey({
          token: lease.token,
          leaseExecutionId: "other-eff",
          rootExecutionId: "other-eff",
        }),
        {},
      ),
    ).toEqual({ reliance: Reliance.Undone });
    conn.onDestroy();
  });

  it("markedCall and reliedCall handle cleared requests, missing second reads, and oneRowChanged checks", async () => {
    const conn = connectionTo(temporarySqlitePath());
    const leases = new SqliteExecutionLeaseRepository(conn, CLOCK, APP);
    const lease = await leases.acquire("t", "root-1", seconds(30));
    if (lease === undefined) throw new Error("expected lease");
    const key = bizKey({ token: lease.token });
    insertedFor(conn.database, key, {
      tenantId: "t",
      rootExecutionId: "root-1",
      executionId: "root-1",
      name: "charge",
      status: OutboundCallStatus.Completed,
      workflow: "wf",
      target: "t",
      operation: "op",
      idempotencyKey: "k-1",
      request: "req",
      attempt: 1,
      attemptOwner: "root-1",
      token: lease.token,
      leaseExecutionId: "root-1",
      step: { nodeId: "s", visitNumber: 1 },
      recordedAt: NOW.toISOString(),
    });

    // 1. reliedCall returns Relied with readAt and full record
    const otherKey = bizKey({
      token: lease.token,
      leaseExecutionId: "other-1",
      rootExecutionId: "other-1",
    });
    const rel = reliedCall(conn.database, otherKey, { at: NOW } as never, NOW.toISOString());
    expect(rel.reliance).toBe(Reliance.Relied);
    if (rel.reliance === Reliance.Relied) {
      expect(rel.record.readAt).toBe(NOW.toISOString());
      expect(rel.record.operation).toBe("op");
    }

    // 2. oneRowChanged throws when UPDATE reports 0 changes in markedOn / isReliedOn
    const origPrepare = conn.database.prepare.bind(conn.database);
    const zeroUpdate = (sql: string): unknown => {
      const stmt = origPrepare(sql);
      if (sql.startsWith("UPDATE outbound_calls SET undo_state")) {
        return Object.assign(Object.create(stmt) as object, { run: () => ({ changes: 0 }) });
      }
      if (sql.startsWith("UPDATE outbound_calls SET relied_by")) {
        return Object.assign(Object.create(stmt) as object, { run: () => ({ changes: 0 }) });
      }
      return stmt;
    };
    const spy = vi.spyOn(conn.database, "prepare").mockImplementation(zeroUpdate as never);
    expect(() =>
      markedCall(conn.database, key, { undoId: "u-1", ttl: days(1), now: NOW } as never),
    ).toThrow("unreachable: 0 rows changed");
    expect(() =>
      reliedCall(
        conn.database,
        bizKey({ token: lease.token, leaseExecutionId: "other-2", rootExecutionId: "other-2" }),
        { at: NOW } as never,
        NOW.toISOString(),
      ),
    ).toThrow("unreachable: 0 rows changed");
    spy.mockRestore();

    // 3. cleared call request reports isCleared -> reliedCall answers Undone
    conn.database
      .prepare(
        `UPDATE outbound_calls SET record = json_set(record, '$.request', '') WHERE tenant_id = ? AND business_key = ?`,
      )
      .run("t", "biz-1");
    expect(
      reliedCall(
        conn.database,
        bizKey({
          token: lease.token,
          leaseExecutionId: "other-clr",
          rootExecutionId: "other-clr",
        }),
        {},
        NOW.toISOString(),
      ),
    ).toEqual({ reliance: Reliance.Undone });

    // 4. reliedCall returns Missing when the record disappears on the second read (use a non-cleared call)
    conn.database
      .prepare(
        `UPDATE outbound_calls SET record = json_set(record, '$.request', 'req') WHERE tenant_id = ? AND business_key = ?`,
      )
      .run("t", "biz-1");
    let selectCount = 0;
    const vanishSpy = vi.spyOn(conn.database, "prepare").mockImplementation(((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("FROM outbound_calls WHERE")) {
        return Object.assign(Object.create(stmt) as object, {
          all: (...args: Parameters<typeof stmt.all>) => {
            selectCount += 1;
            return selectCount === 2 ? [] : stmt.all(...args);
          },
        });
      }
      return stmt;
    }) as never);
    const vanished = reliedCall(
      conn.database,
      bizKey({ token: lease.token, leaseExecutionId: "other-3", rootExecutionId: "other-3" }),
      { at: NOW } as never,
      NOW.toISOString(),
    );
    vanishSpy.mockRestore();
    expect(vanished).toEqual({ reliance: Reliance.Missing });
    conn.onDestroy();
  });

  it("fenced markUndoBegun raises the sqlite fence mark, and retire forgets wake refusals", async () => {
    const conn = connectionTo(temporarySqlitePath());
    const leases = new SqliteExecutionLeaseRepository(conn, CLOCK, APP);
    const effects = new SqliteFencedEffectRepository(conn, CLOCK);
    const lease = await leases.acquire("t", "root-1", seconds(30));
    if (lease === undefined) throw new Error("expected lease");

    // raiseSqliteMark through markUndoBegun records the lease token in fenced_effect_marks
    await effects.markUndoBegun(bizKey({ token: lease.token }), {
      by: "a".repeat(64),
    });
    const markRow = conn.database
      .prepare("SELECT highest_token FROM fenced_effect_marks WHERE scope_key = ?")
      .get("t:root-1") as { highest_token: number } | undefined;
    expect(markRow?.highest_token).toBe(lease.token);

    // retire clears wake refusals for the tree
    conn.database
      .prepare(
        `INSERT OR REPLACE INTO agboss_wake_refusals
         (tenant_id, kind, row_id, application_name, build_id, root_execution_id, build_sequence, row_version, reason, attempts, refused_at, next_attempt_at)
         VALUES ('t', 'root', 'r-1', 'test', 'b-1', 'root-1', 1, 'v-1', 'test', 1, 0, 0)`,
      )
      .run();
    await leases.retire(lease);
    const left = conn.database
      .prepare(
        "SELECT COUNT(*) AS n FROM agboss_wake_refusals WHERE tenant_id = 't' AND root_execution_id = 'root-1'",
      )
      .get() as { n: number };
    expect(left.n).toBe(0);
    conn.onDestroy();
  });
});
