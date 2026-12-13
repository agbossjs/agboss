import { ExecutionStatus, type ExecutionOutput } from "../../app/types.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history-types.js";
import { routeSignatureOf } from "../../infrastructure/execution-history-search.js";
import { ShadowEnd, type ShadowSide } from "./shadow-kinds.js";

/** Both sides of a replay as structure (#1477): statuses, finishes, route signatures, error codes, cost — no value. */

const KEPT_END: Readonly<Record<ExecutionHistoryStatus, ShadowEnd>> = {
  [ExecutionHistoryStatus.Running]: ShadowEnd.Paused,
  [ExecutionHistoryStatus.Paused]: ShadowEnd.Paused,
  [ExecutionHistoryStatus.Finished]: ShadowEnd.Finished,
  [ExecutionHistoryStatus.Failed]: ShadowEnd.Failed,
  [ExecutionHistoryStatus.Stopped]: ShadowEnd.Stopped,
  [ExecutionHistoryStatus.Cancelled]: ShadowEnd.Cancelled,
};

const OUTPUT_END: Readonly<Record<ExecutionStatus, ShadowEnd>> = {
  [ExecutionStatus.Finished]: ShadowEnd.Finished,
  [ExecutionStatus.Paused]: ShadowEnd.Paused,
  [ExecutionStatus.Stopped]: ShadowEnd.Stopped,
  [ExecutionStatus.Cancelled]: ShadowEnd.Cancelled,
};

/** What production did. */
export function keptSideOf(record: ExecutionHistoryRecord): ShadowSide {
  // a record that never ended has no latency: "undefined" is no instant, and NaN leaves it out
  const latencyMs = Date.parse(String(record.endedAt)) - Date.parse(record.startedAt);
  return {
    end: KEPT_END[record.status],
    ...(record.finish === undefined ? {} : { finish: record.finish.name }),
    routeSignature: routeSignatureOf(record.path),
    ...(record.error === undefined ? {} : { errorCode: record.error.code }),
    usd: record.spend.totalUsd,
    tokens: record.spend.inputTokens + record.spend.outputTokens,
    ...(Number.isFinite(latencyMs) ? { latencyMs } : {}),
  };
}

/** What the candidate spent and how long it took. */
export interface CandidateCost {
  readonly usd: number;
  readonly tokens: number;
  readonly latencyMs: number;
}

/** How the candidate ended: its last output, with the whole spend it reports. */
export const endedSideOf = (output: ExecutionOutput, latencyMs: number): ShadowSide => ({
  end: OUTPUT_END[output.status],
  ...(output.finish === undefined ? {} : { finish: output.finish.name }),
  routeSignature: routeSignatureOf(output.path),
  usd: output.spend.totalUsd,
  tokens: output.spend.inputTokens + output.spend.outputTokens,
  latencyMs,
});

/** The code of what the candidate failed with: an `AGBossError`'s, else `internal` (never its message). */
export function failureCodeOf(error: unknown): string {
  const code: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" ? code : "internal";
}

/** The candidate failed, and kept no record: what its agents' model calls were heard to spend. */
export const failedSideOf = (error: unknown, cost: CandidateCost): ShadowSide => ({
  end: ShadowEnd.Failed,
  errorCode: failureCodeOf(error),
  ...cost,
});
