import { usd } from "../units/index.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { idsOfColumns, readStoredRow } from "../core/stored-json.js";
import { storedTextOf, textOf, toTurn } from "./schema.js";
import type { ErasedWriteGuard, MemoryStore, NewSummary, Summary, Turn } from "./types.js";
import { inWriteTransaction } from "./write-transaction.js";

const SummaryRow = z.object({
  id: z.string(),
  tenant_id: z.string(),
  thread_id: z.string(),
  bundle: z.string(),
  from_tern: z.string(),
  to_tern: z.string(),
  turns: z.number(),
  text: z.string(),
  cost_usd: z.number(),
  created_at: z.string(),
  compaction: z.string(),
});

const toSummary = (row: unknown): Summary => {
  const r = readStoredRow({
    what: "turn summary",
    row,
    schema: SummaryRow,
    ids: (columns) => idsOfColumns(columns, { summaryId: "id", threadId: "thread_id" }),
  });
  return {
    id: r.id,
    tenantId: r.tenant_id,
    threadId: r.thread_id,
    workflow: r.bundle,
    memory: r.compaction,
    fromTurnId: r.from_tern,
    toTurnId: r.to_tern,
    turns: r.turns,
    text: textOf(r.text, "turn summary text", { summaryId: r.id, threadId: r.thread_id }),
    costUsd: usd(r.cost_usd),
    createdAt: r.created_at,
  };
};

const Count = z.object({ n: z.number() });
const Seq = z.object({ seq: z.number() });

/**
 * The position of a turn, 0 for one that is gone (#1661), as before the thread's first turn: a run beside this one may have
 * pruned it, and a single summary keeps the turn it began at.
 */
const seqOrZero = (db: DatabaseSync, turnId: string): number => {
  const row = db.prepare("SELECT rowid AS seq FROM terns WHERE id = ?").get(turnId);
  return row === undefined ? 0 : Seq.parse(row).seq;
};

/** A thread as the queries name it: its tenant and its id (#261 S72). */
const OF_THREAD = "tenant_id = ? AND thread_id = ?";

/** A compaction's summaries of a thread (#120 PR 3). */
const OF_COMPACTION = `${OF_THREAD} AND compaction = ?`;

const lastCovered = (
  db: DatabaseSync,
  tenantId: string,
  threadId: string,
  memory: string,
): number =>
  Count.parse(
    db
      .prepare(`SELECT COALESCE(MAX(to_seq), 0) AS n FROM summaries WHERE ${OF_COMPACTION}`)
      .get(tenantId, threadId, memory),
  ).n;

function turnReads(db: DatabaseSync): Pick<MemoryStore, "uncovered" | "before" | "turnNumber"> {
  const turns = (sql: string, ...params: SQLInputValue[]): Turn[] =>
    db
      .prepare(sql)
      .all(...params)
      .map(toTurn);
  return {
    uncovered: (tenantId, threadId, memory) =>
      Promise.resolve(
        turns(
          `SELECT * FROM terns WHERE ${OF_THREAD} AND rowid > ? ORDER BY rowid`,
          tenantId,
          threadId,
          lastCovered(db, tenantId, threadId, memory),
        ),
      ),
    before: (tenantId, threadId, turnId, limit) =>
      Promise.resolve(
        turns(
          `SELECT * FROM (SELECT rowid AS seq, * FROM terns WHERE ${OF_THREAD} AND rowid < ?
           ORDER BY rowid DESC LIMIT ?) ORDER BY seq`,
          tenantId,
          threadId,
          seqOrZero(db, turnId),
          limit,
        ),
      ),
    turnNumber: (tenantId, threadId, turnId) =>
      Promise.resolve(
        Count.parse(
          db
            .prepare(`SELECT COUNT(*) AS n FROM terns WHERE ${OF_THREAD} AND rowid <= ?`)
            .get(tenantId, threadId, seqOrZero(db, turnId)),
        ).n,
      ),
  };
}

/**
 * Whether another run was here first: a turn the summary newly covers — its last, or its first new one — is gone, or already
 * covered by a summary of the same memory. Two runs of a thread may summarise the same turns at once; the first one counts.
 */
function isTaken(
  db: DatabaseSync,
  summary: Pick<NewSummary, "tenantId" | "threadId" | "memory">,
  toSeq: number,
  firstNewTurnId: string | undefined,
): boolean {
  const { tenantId, threadId, memory } = summary;
  const firstSeq = firstNewTurnId === undefined ? toSeq : seqOrZero(db, firstNewTurnId);
  const covered = lastCovered(db, tenantId, threadId, memory);
  // a turn that is gone is at 0: never above what is covered
  return Math.min(firstSeq, toSeq) <= covered;
}

/**
 * The summary's row in one write transaction with what it reads: the erased check of the tree that wrote it (#1471), then the
 * turns it covers — an erasure beside it takes the row with them or refuses it. `undefined`, nothing written: `isTaken`.
 */
function insertSummary(
  db: DatabaseSync,
  createdAt: string,
  given: NewSummary,
  refuseErased: ErasedWriteGuard,
): Summary | undefined {
  const { rootExecutionId, firstNewTurnId, ...summary } = given;
  return inWriteTransaction(db, () => {
    if (rootExecutionId !== undefined)
      refuseErased({ tenantId: summary.tenantId, rootExecutionId }, "addSummary");
    const toSeq = seqOrZero(db, summary.toTurnId);
    if (isTaken(db, summary, toSeq, firstNewTurnId)) return undefined;
    const stored: Summary = { ...summary, id: randomUUID(), createdAt };
    db.prepare("INSERT INTO summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      stored.id,
      stored.tenantId,
      stored.threadId,
      stored.workflow,
      stored.fromTurnId,
      stored.toTurnId,
      seqOrZero(db, stored.fromTurnId),
      toSeq,
      stored.turns,
      storedTextOf(stored.text),
      stored.costUsd,
      stored.createdAt,
      stored.memory,
    );
    return stored;
  });
}

function summaryMethods(
  db: DatabaseSync,
  now: () => Date,
  refuseErased: ErasedWriteGuard,
): Pick<MemoryStore, "addSummary" | "latestSummaries" | "summaryCount"> {
  return {
    // in a promise's executor: a refused write (an erased tree) rejects, never throws at the call
    addSummary: (summary) =>
      new Promise((resolve) => {
        resolve(insertSummary(db, now().toISOString(), summary, refuseErased));
      }),
    latestSummaries: (tenantId, threadId, memory, limit) =>
      Promise.resolve(
        db
          .prepare(
            `SELECT * FROM (SELECT * FROM summaries WHERE ${OF_COMPACTION}
             ORDER BY to_seq DESC LIMIT ?) ORDER BY to_seq`,
          )
          .all(tenantId, threadId, memory, limit)
          .map(toSummary),
      ),
    summaryCount: (tenantId, threadId, memory) =>
      Promise.resolve(
        Count.parse(
          db
            .prepare(`SELECT COUNT(*) AS n FROM summaries WHERE ${OF_COMPACTION}`)
            .get(tenantId, threadId, memory),
        ).n,
      ),
  };
}

/** Conversation memory on the Turn database (table `summaries`, migration 3). */
export const memoryMethods = (
  db: DatabaseSync,
  now: () => Date,
  refuseErased: ErasedWriteGuard,
): MemoryStore => ({
  ...turnReads(db),
  ...summaryMethods(db, now, refuseErased),
});
