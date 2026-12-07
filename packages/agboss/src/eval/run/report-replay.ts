import type { Usd } from "../../units/index.js";

/** What `--replay-unchanged` leaves in a run artifact (#863): the cost a replayed run kept, and the decisions of a session. */

/** What a recorded run had cost when it ran live: kept on the run that replays it, never counted as spend. */
export interface EvalReplayedCost {
  readonly executionUsd: Usd;
  readonly judgeUsd: Usd;
  readonly totalUsd: Usd;
  readonly executionTokens?: number;
  /** ISO 8601 instant the entry was recorded. */
  readonly recordedAt: string;
}

/** One value `--replay-unchanged` decided: replayed from the cache, or run live and why. */
export interface EvalReplayDecisionReport {
  readonly kind: "run" | "step" | "judge";
  readonly case: string;
  readonly run: number;
  readonly judge?: string;
  /** A workflow step: its node's name. */
  readonly node?: string;
  /** A workflow step: its visit of the node, from 1. */
  readonly visit?: number;
  /** A workflow step: its copy, from 1. */
  readonly copy?: number;
  /** A workflow step in a per-item run: the item's index, from 0. */
  readonly item?: number;
  readonly outcome: "replayed" | "live";
  /** Live: `absent`, `manifest` (a dependency differs), `unpinned`, `expired`, `tampered`, … */
  readonly reason?: string;
  /** Live, because a dependency differs: one line per part, `tool implementation changed: issue-refund-tool`. */
  readonly invalidations?: readonly string[];
  /** Replayed step: how long the live step took and how many replies of its agent its judges turned down; telemetry, not spend. */
  readonly savedLatencyMs?: number;
  /** Replayed step: the replies its judges turned down; telemetry, not spend. */
  readonly savedRetries?: number;
}

/** What a run did with the replay cache (#863): present only under `--replay-unchanged`. */
export interface EvalReplayReport {
  /** How old an entry could be, in milliseconds. */
  readonly ttlMs: number;
  readonly runs: { readonly replayed: number; readonly live: number };
  /** The steps of a workflow's agents and model routers (decision 142). */
  readonly steps: { readonly replayed: number; readonly live: number };
  readonly judges: { readonly replayed: number; readonly live: number };
  /** What the replayed values had cost live, which this run did not spend. */
  readonly savedUsd: number;
  readonly savedTokens: number;
  readonly decisions: readonly EvalReplayDecisionReport[];
}

/** What a replayed model judge's check adds: it called no model and `spentUsd` is absent; the recorded verdict's cost is telemetry only. */
export interface EvalReplayedCheck {
  /** The verdict was satisfied from `.agboss/eval-cache/` (#863). */
  readonly isReplayed?: boolean;
  readonly replayedUsd?: Usd;
  readonly replayedTokens?: number;
}

/** What a replayed run adds: it spent nothing now, and what the recorded run had cost is kept as telemetry (#863). */
export interface EvalReplayedRun {
  readonly replayedFrom?: EvalReplayedCost;
}

/** What a run artifact says of the replay cache: present only under `--replay-unchanged`. */
export interface EvalReplaySession {
  readonly replay?: EvalReplayReport;
}
