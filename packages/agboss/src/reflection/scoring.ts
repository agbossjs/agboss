import type { AssembledApplication } from "../application/assemble.js";
import type { AppDeps } from "../app/app-deps.js";
import type { SealKeys } from "../app/sealed-checkpointer.js";
import { Injectable } from "../components/decorators.js";
import type { Class } from "../components/injection.js";
import { AGBossError } from "../core/errors.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import type { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import type { Usd } from "../units/index.js";

/** What `ReflectionService.scoreSample` takes and gives (#1664), and the instance it scores on. */

/** Which kept runs to score, and what it may cost. */
export interface ReflectionScoreRequest {
  readonly tenantId: string;
  /** The name of the workflow whose finished runs are scored. */
  readonly workflow: string;
  /** The judges, by class or name; default every one the application declares for the workflow. */
  readonly judges?: readonly (Class | string)[] | undefined;
  /** The share of the runs to score, above 0 and up to 1. Default 0.1. The same runs are in it every time, and in every larger one. */
  readonly sampleRate?: number | undefined;
  /** The most US dollars it may spend. This or `maxTokens` is required. The call that reaches it is the last one. */
  readonly maxSpendUsd?: Usd | undefined;
  /** The most tokens it may spend. */
  readonly maxTokens?: number | undefined;
  /** Only the runs started at or after it. Default the last 7 days. */
  readonly sinceMs?: number | undefined;
  /**
   * The caller's key of this request, up to 24 hours: the same request under it is not scored a second time — it is answered with the
   * first one's report, or refused while that runs; one a crash or `signal` cut short goes on with what is left of its limits. Another request
   * under the key is refused (`ReflectionScoreKeyError`, both). Only a digest of it is kept.
   */
  readonly idempotencyKey?: string | undefined;
  /** Stops it before the next run. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Why it stopped before the sample's end: a limit, a model without a price under `maxSpendUsd` alone, three calls in a row, of one judge
 * or of all, that failed without saying what they cost (`"unknown-cost"`, a provider that times out), the caller, another instance that took the
 * request's key over, or a dry run.
 */
export type ReflectionScoreStop =
  "spend" | "tokens" | "unpriced" | "unknown-cost" | "signal" | "taken-over" | "dry-run";

/** What a call scored. A pair is one run and one judge. */
export interface ReflectionScoreReport {
  /** The pairs a judge passed. */
  readonly passed: number;
  /** The pairs a judge failed. */
  readonly failed: number;
  /** The pairs whose judge was asked and gave no verdict; asked again by a later call unless something was paid for it. */
  readonly noVerdict: number;
  /** The pairs scored before, or being scored by another call now. */
  readonly alreadyClaimed: number;
  /** The pairs whose run was erased, swept or taken over meanwhile: nothing of their verdict is kept, its cost is counted here. */
  readonly discarded: number;
  /**
   * What the calls of this one cost, and what a crashed one before them may have: a run taken over counts both. A call that
   * failed without saying its cost counts as the dearest one before it. It is in the instance's
   * metrics as well, and counts in no budget of the application.
   */
  readonly spentUsd: number;
  readonly spentTokens: number;
  readonly stoppedBy?: ReflectionScoreStop | undefined;
}

/** What a `ReflectionScoreKeyError` is made of. */
export interface ReflectionScoreKeyErrorOptions {
  /** Whether it is this very request that still runs; else the key is another request's. */
  readonly isRunning: boolean;
  readonly cause?: unknown;
}

/** The `idempotencyKey` is in use: by this request, which still runs, or by another. Nothing was spent. */
export class ReflectionScoreKeyError extends AGBossError {
  static override readonly code = "reflection.score-key-in-use" as const;
  declare readonly code: typeof ReflectionScoreKeyError.code;
  override name = "ReflectionScoreKeyError";
  readonly isRunning: boolean;

  constructor({ isRunning, cause }: ReflectionScoreKeyErrorOptions) {
    const why = isRunning
      ? "the scoring asked under this idempotencyKey still runs: ask again later for its report"
      : "this idempotencyKey was given with another request: give each request a key of its own";
    super(`[reflection.score-key-in-use] ${why} — nothing was spent`, { cause });
    this.isRunning = isRunning;
  }
}

/** What reading a sample's masked preview checks: sealing keys and effective `historyTtl` per workflow. */
export interface PreviewReadPolicy {
  readonly keys?: SealKeys | undefined;
  readonly now?: (() => Date) | undefined;
  readonly historyTtls?: ReadonlyMap<string, number> | undefined;
  /** When the run ended, by its kept history record; `undefined` once the record is gone. */
  readonly endedAtOf?: (tenantId: string, executionId: string) => Promise<Date | undefined>;
}

/** Whether a stored preview is still within its workflow's effective `historyTtl`. */
export function isPreviewKept(
  // the run's end, never the sample's time: feedback writes a sample long after the run
  sample: { readonly workflow: string; readonly endedAt: Date | undefined },
  policy: PreviewReadPolicy | undefined,
): boolean {
  const ttls = policy?.historyTtls;
  if (ttls === undefined) return true;
  const ttl = ttls.get(sample.workflow);
  if (ttl === undefined || ttl <= 0) return false;
  const now = policy?.now?.();
  if (now === undefined || sample.endedAt === undefined) return false;
  return sample.endedAt.getTime() + ttl > now.getTime();
}

/** What scoring needs of the instance it runs on. */
export interface ScoringInstance {
  readonly assembled: AssembledApplication;
  readonly env: NodeJS.ProcessEnv;
  readonly store: ReflectionRollupRepository;
  /** The business clock: the one that stamps the history. */
  readonly clock: Clock;
  /** The deps of the application's workflows. */
  readonly workflows: readonly AppDeps[];
  /** Keys for opening sealed anomaly previews when `@DatabaseStorage({ piiSecret })` is configured (#1664 AC4). */
  readonly previewSeal?: SealKeys | undefined;
  /** Effective history retention per workflow that keeps history; used to drop expired previews at read. */
  readonly previewHistoryTtls?: ReadonlyMap<string, number> | undefined;
}

/**
 * The instance of each `ReflectionScoring`. This is in-process state, on purpose: the workflows inject the service before their
 * instance exists, so `bindScoring` sets it afterwards, once. It is wiring and holds nothing of any execution.
 */
const instances = new WeakMap<ReflectionScoring, ScoringInstance>();

/** @internal The way from a `ReflectionService` to its instance: bound once the workflows are built, as they inject the service. */
@Injectable({ effect: "reads" })
export class ReflectionScoring {
  /** Scores the sample. */
  async score(request: ReflectionScoreRequest): Promise<ReflectionScoreReport> {
    const { scoredSample } = await lazyLoad(import("./score-sample.js"));
    return scoredSample(instances.get(this), request);
  }

  /** Sealing keys and history retention bounds for opening anomaly previews on this instance. */
  previewPolicy(): PreviewReadPolicy | undefined {
    const instance = instances.get(this);
    if (instance === undefined) return undefined;
    return {
      keys: instance.previewSeal,
      now: () => instance.clock.now(),
      endedAtOf: async (tenantId, executionId) => {
        const history = instance.workflows.find((one) => one.executionHistory !== undefined)
          ?.executionHistory?.repository;
        const record = await history?.findByTenantIdAndExecutionId(tenantId, executionId);
        return record?.endedAt === undefined ? undefined : new Date(record.endedAt);
      },
      ...(instance.previewHistoryTtls === undefined
        ? {}
        : { historyTtls: instance.previewHistoryTtls }),
    };
  }
}

/** @internal Tells `scoring` the instance whose runs it scores. */
export const bindScoring = (scoring: ReflectionScoring, instance: ScoringInstance): void => {
  instances.set(scoring, instance);
};
