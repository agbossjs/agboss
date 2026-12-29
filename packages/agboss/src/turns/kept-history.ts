import type { Bytes } from "../units/index.js";
import type { Turn, TurnStatus } from "./types.js";

/**
 * How much of a thread is kept (#1661, `@Memory({ keptHistory })`), one rule for every store: what a Turn's stored size is,
 * and which Turns are past a limit. A store reads the thread's rows (`SizedTurn`) and removes what `turnsPastLimits` names.
 */

/** A limit of a thread's history: its stored size, its number of turns, or both — then the one reached first applies. */
export type KeptHistoryLimit =
  | { readonly maxSize: Bytes; readonly maxTurns?: number | undefined }
  | { readonly maxTurns: number; readonly maxSize?: Bytes | undefined };

/** A memory that writes summaries, and how many of its newest ones its readers see: the older ones are removed. */
export interface KeptSummaries {
  readonly memory: string;
  readonly summaries: number;
  /**
   * The compaction could not run now (no budget left, no model): the limits then remove turns it has not summarised, too.
   * Left out, such a turn stays, over the limits, until a compaction has summarised it.
   */
  readonly isSkipped?: boolean | undefined;
}

/** What a prune removed. */
export interface PrunedTurns {
  /** How many Turns went. */
  readonly removed: number;
  /** How many of them a memory reads and a compaction that was skipped (`KeptSummaries.isSkipped`) had not summarised yet. */
  readonly unsummarised: number;
}

/** Whether a memory reads the Turn (S8): it finished, or an eval case wrote it (#396 S6), with a reply. */
export const isReadableTurn = (turn: Pick<Turn, "status" | "replyWith">): boolean =>
  (turn.status === "answered" || turn.status === "written") && turn.replyWith !== "";

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * The stored size of a Turn: the UTF-8 bytes of the JSON texts (`JSON.stringify`) of its `task`, `replyWith`, `stopReason`,
 * `route` and `steps`. The same in every store, whatever its columns are; ids, versions and dates are not counted.
 */
export const storedTurnBytes = (
  turn: Pick<Turn, "task" | "replyWith" | "stopReason" | "route" | "steps">,
): number =>
  jsonBytes(turn.task) +
  jsonBytes(turn.replyWith) +
  jsonBytes(turn.stopReason) +
  jsonBytes(turn.route) +
  jsonBytes(turn.steps);

/** The stored size of a summary: the UTF-8 bytes of its text as JSON. */
export const storedSummaryBytes = (summary: { readonly text: string }): number =>
  jsonBytes(summary.text);

/** A Turn as the limits see it. */
export interface SizedTurn {
  readonly status: TurnStatus;
  /** `isReadableTurn`: a finished Turn with a reply, what a memory reads. */
  readonly isReadable: boolean;
  /** `storedTurnBytes`. */
  readonly bytes: number;
}

/** The statuses of a Turn whose execution may still move: neither it nor its thread is ever removed. Every other one is final. */
export const LIVE_STATUSES: readonly TurnStatus[] = ["running", "paused", "queued"];

const isLive = ({ status }: SizedTurn): boolean => LIVE_STATUSES.includes(status);

const isCount = (value: number): boolean => Number.isInteger(value) && value >= 1;
const isSize = (value: number): boolean => Number.isFinite(value) && value > 0;

/** Refuses what is no limit: a prune by it would remove everything, or nothing. */
export function assertKeptLimits(limits: readonly KeptHistoryLimit[]): void {
  const isLimit = ({ maxSize, maxTurns }: KeptHistoryLimit): boolean =>
    (maxSize !== undefined || maxTurns !== undefined) &&
    (maxTurns === undefined || isCount(maxTurns)) &&
    (maxSize === undefined || isSize(maxSize));
  if (limits.length === 0 || !limits.every(isLimit))
    throw new RangeError(
      "limits are one or more of { maxSize: bytes above 0, maxTurns: a whole number from 1 }",
    );
}

/** The Turns of one kind a limit keeps, taken newest first until the first that does not fit; where it stopped. */
class Room {
  constructor(
    private readonly maxTurns: number,
    private bytesLeft: number,
  ) {}

  /** The positions of `candidates` kept: as many as fit, the first one always when `isFirstKept`. */
  taken(rows: readonly SizedTurn[], candidates: readonly number[], isFirstKept: boolean): number[] {
    const kept: number[] = [];
    for (const at of candidates) {
      const bytes = rows[at]?.bytes ?? 0;
      const isForced = isFirstKept && kept.length === 0;
      if (!isForced && (kept.length >= this.maxTurns || bytes > this.bytesLeft)) break;
      this.bytesLeft -= bytes;
      kept.push(at);
    }
    return kept;
  }
}

/** The positions one limit keeps of `rows`, newest first. */
function keptBy(
  rows: readonly SizedTurn[],
  limit: KeptHistoryLimit,
  summaryBytes: number,
): ReadonlySet<number> {
  const positions = [...rows.keys()];
  const of = (isWanted: (row: SizedTurn) => boolean): number[] =>
    positions.filter((at) => {
      const row = rows[at];
      return row !== undefined && isWanted(row);
    });
  const live = of(isLive);
  const readable = of((row) => row.isReadable);
  const others = of((row) => !row.isReadable);
  const fixed = live.reduce((sum, at) => sum + (rows[at]?.bytes ?? 0), summaryBytes);
  const room = new Room(
    limit.maxTurns ?? Number.POSITIVE_INFINITY,
    (limit.maxSize ?? Number.POSITIVE_INFINITY) - fixed,
  );
  const keptReadable = room.taken(rows, readable, true);
  // a run that is no turn (failed, cancelled) goes with the turns older than the first one that did not fit
  const cut = readable[keptReadable.length] ?? Number.POSITIVE_INFINITY;
  // the newest `maxTurns` of them, those that may still move among them
  const newer = others
    .filter((at) => at < cut)
    .slice(0, limit.maxTurns)
    .filter((at) => !live.includes(at));
  return new Set([...live, ...keptReadable, ...room.taken(rows, newer, newer[0] === 0)]);
}

/**
 * The Turns past every one of `limits` (a thread's memories may each have one: a Turn goes once none of them keeps it), oldest
 * first. `rows` are all the thread's Turns, newest first; `summaryBytes` is what its summaries take of the size.
 *
 * Kept whatever the limit is: a Turn still `running`, `paused` or `queued`, the newest Turn a memory reads and the newest of all.
 * Turns a memory reads are taken first, so failed runs never push the conversation out; those get the room that is left.
 */
export function turnsPastLimits<T extends SizedTurn>(
  rows: readonly T[],
  limits: readonly KeptHistoryLimit[],
  summaryBytes: number,
): T[] {
  assertKeptLimits(limits);
  const kept = limits.map((limit) => keptBy(rows, limit, summaryBytes));
  return rows.filter((_, at) => !kept.some((one) => one.has(at))).reverse();
}
