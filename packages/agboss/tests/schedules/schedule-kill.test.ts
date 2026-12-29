/**
 * #1615 AC2: real processes over one SQLite file that fire one schedule and are killed at every step of a fire — before and
 * after the reservation, the enqueue and the commit —, while others go on or come back. Every slot of the ledger ran, as one
 * execution, and the schedule goes on.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startNode, type NodeChild } from "../helpers/process.js";
import { KILLED_SLOTS } from "./fixtures/killed.application.js";

const SCRIPT = fileURLToPath(new URL("./schedule-kill-process.ts", import.meta.url));

const MOMENTS = [
  "before-reserveFire",
  "after-reserveFire",
  "before-enqueue",
  "after-enqueue",
  "before-commitEvaluation",
  "after-commitEvaluation",
] as const;

let dir = "";
const children: NodeChild[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "schedule-kill-"));
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.process.kill("SIGKILL");
    await child.exited;
  }
  rmSync(dir, { recursive: true, force: true });
});

const runsFile = (): string => join(dir, "runs.log");
const databaseFile = (): string => join(dir, "app.sqlite");

async function started(origin: number, moment = "never", nth = 1): Promise<NodeChild> {
  const child = startNode(["--import", "tsx", SCRIPT, moment, String(nth)], {
    env: {
      ...process.env,
      AGBOSS_SQLITE_TEST_PATH: databaseFile(),
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "schedule-kill-idempotency-secret-0123456789",
      SCHEDULE_KILL_ORIGIN: String(origin),
      SCHEDULE_KILL_RUNS: runsFile(),
    },
  });
  children.push(child);
  await child.waitFor((message) => message === "ready", 60_000);
  return child;
}

/** The executions each slot ran as, from the file the actions wrote. */
function ranBySlot(): ReadonlyMap<number, ReadonlySet<string>> {
  const ran = new Map<number, Set<string>>();
  if (!existsSync(runsFile())) return ran;
  for (const line of readFileSync(runsFile(), "utf8").split("\n").filter(Boolean)) {
    const [slot = "", executionId = ""] = line.split(" ");
    const at = Date.parse(slot);
    ran.set(at, (ran.get(at) ?? new Set<string>()).add(executionId));
  }
  return ran;
}

/** The ledger and the reservation, read on a connection of its own. */
function stored() {
  const database = new DatabaseSync(databaseFile());
  try {
    const fires = database
      .prepare("SELECT slot_at, execution_id FROM agboss_schedule_fires ORDER BY slot_at")
      .all()
      .map((row) => ({ slot: Number(row.slot_at), executionId: String(row.execution_id) }));
    const row = database.prepare("SELECT reserved_slot_at FROM agboss_schedules").get();
    return { fires, reserved: row?.reserved_slot_at ?? undefined };
  } finally {
    database.close();
  }
}

/** What the file holds about each fired slot that did not run: without it a failure names an id of a file already removed. */
function leftBehind(): string {
  const database = new DatabaseSync(databaseFile());
  try {
    const ran = ranBySlot();
    const rows = (sql: string, id: string) => database.prepare(sql).all(id);
    return JSON.stringify(
      stored()
        .fires.filter(({ slot }) => !ran.has(slot))
        .map(({ slot, executionId }) => ({
          slot,
          executionId,
          queued: rows(
            "SELECT status, instance_id, claimed_at, ended_at FROM root_execution_queue WHERE execution_id = ?",
            executionId,
          ),
          turn: rows("SELECT status, stop_reason FROM terns WHERE run_id = ?", executionId),
          lease: rows("SELECT * FROM execution_leases WHERE root_execution_id = ?", executionId),
          fence: rows("SELECT * FROM agboss_tree_fences WHERE root_execution_id = ?", executionId),
          tree: rows(
            "SELECT tree_key, value FROM execution_tree_keys WHERE root_execution_id = ?",
            executionId,
          ),
        })),
    );
  } finally {
    database.close();
  }
}

describe("#1615: processes killed in the middle of a fire", () => {
  it("every fired slot ran as one execution, whoever died where, and the schedule goes on", async () => {
    const origin = Date.now();
    for (const [index, moment] of MOMENTS.entries()) {
      const doomed = await started(origin, moment, 1 + (index % 2));
      const { signal } = await doomed.exited;
      expect(signal, moment).toBe("SIGKILL");
    }
    // two that live take what the dead left, together
    await Promise.all([started(origin), started(origin)]);
    const before = stored().fires.length;

    await vi
      .waitFor(
        () => {
          const { fires, reserved } = stored();
          const ran = ranBySlot();
          expect(fires.length).toBeGreaterThan(before + 5);
          expect(reserved).toBeUndefined();
          expect(fires.filter(({ slot }) => !ran.has(slot))).toEqual([]);
        },
        { timeout: 90_000, interval: 100 },
      )
      .catch((error: unknown) => {
        throw new Error(`${String(error)}\nfired and not run: ${leftBehind()}`, { cause: error });
      });

    const { fires } = stored();
    const ledger = new Map(fires.map(({ slot, executionId }) => [slot, executionId]));
    const ran = ranBySlot();
    expect([...ran.values()].filter((ids) => ids.size > 1)).toEqual([]);
    for (const [slot, ids] of ran) {
      expect(slot % KILLED_SLOTS).toBe(0);
      if (ledger.has(slot)) expect([...ids]).toEqual([ledger.get(slot)]);
    }
  }, 240_000);
});
