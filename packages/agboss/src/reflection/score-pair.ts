import { randomUUID } from "node:crypto";
import { ownerFactsOf } from "../app/reflection-hook.js";
import { ErasureInProgressError } from "../core/erasure-errors.js";
import { PiiError } from "../core/error-families/limit-errors.js";
import { isPaidError } from "../core/error-families/paid.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { isCodeJudge } from "../components/judge-decorators.js";
import { criterionLoaderOf } from "../eval/judge-gate/judge-world.js";
import { judgeVerdictOn } from "../eval/run/judge-check.js";
import { traceJudgedTurnOf } from "../eval/score/score-judging.js";
import type { UsageRecord } from "../finops/usage.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { NO_METRICS } from "../infrastructure/reflection-rollup-merge.js";
import type {
  JudgeSpendMetrics,
  ReflectionBucketDelta,
} from "../infrastructure/reflection-rollup-types.js";
import type {
  ReflectionScoreClaim,
  ReflectionScoreClaimed,
  ReflectionScoreSettlement,
} from "../infrastructure/reflection-score-types.js";
import { bucketKeyOf } from "./bucket-key.js";
import { providerOf, type JudgeHome } from "./judge-certificate.js";
import { factsOfRecord } from "./record-facts.js";
import { whileHeld } from "./score-lease.js";
import type { KeptHistory, SampleJudge } from "./score-request.js";
import type { ScoreSpend } from "./score-spend.js";
import type { ReflectionScoreReport, ScoringInstance } from "./scoring.js";

/** What became of one run and one judge: the counter of the report it adds to. */
export type PairOutcome = Exclude<
  keyof ReflectionScoreReport,
  "spentUsd" | "spentTokens" | "stoppedBy"
>;

/** Whether the store refused because the run's data is, or is being, erased. */
const isErasure = (error: unknown): boolean =>
  error instanceof ExecutionError.Erased || error instanceof ErasureInProgressError;

/** `work`, or `undefined` when the run's data is, or is being, erased. */
const unlessErased = async <T>(work: Promise<T>): Promise<T | undefined> => {
  try {
    return await work;
  } catch (error) {
    if (isErasure(error)) return undefined;
    throw error;
  }
};

/** Whether nothing was sent, a PII policy refusing the text, or its detector answered and said what that cost. */
const isPricedRefusal = (error: unknown): boolean =>
  error instanceof PiiError.Refused || (error instanceof PiiError && error.usage.length > 0);

/** Whether the judge's own model answered and said what that cost. */
const isToldBy = (judge: string, spent: readonly UsageRecord[]): boolean =>
  spent.some((one) => one.caller === `judge:${judge}`);

/** Whether the judge's call, or a detector's before it, failed and nothing says what it cost. */
const isOfUnknownCost = (
  { meta }: SampleJudge,
  error: unknown,
  spent: readonly UsageRecord[],
): boolean => !isCodeJudge(meta) && !isPricedRefusal(error) && !isToldBy(meta.name, spent);

/**
 * One run scored by one judge (#1664): claimed, read again, judged, settled. The claim comes before the model call, so of two
 * instances one pays; the run is read after the claim and the settlement checks the erasure's fences itself, so no verdict on an
 * erased run is kept, whenever the erasure came.
 */
export class PairScorer {
  constructor(
    private readonly instance: ScoringInstance,
    private readonly home: JudgeHome,
    private readonly kept: KeptHistory,
    private readonly spend: ScoreSpend,
    /** Says that the request's work goes on, as the claim of its key has a lease of its own. */
    private readonly goesOn: () => Promise<boolean>,
  ) {}

  async scored(run: ExecutionHistoryRecord, judge: SampleJudge): Promise<PairOutcome> {
    const claim = await this.#claimOf(run, judge);
    // an owner nobody can read is one an erasure would not find the row by
    if (claim === undefined) return "discarded";
    const { store } = this.instance;
    const claimed = await unlessErased(store.claimScore(claim));
    if (claimed === undefined) return "discarded";
    if (!claimed.isClaimed) return "alreadyClaimed";
    const lostAttempts = isCodeJudge(judge.meta) ? 0 : claimed.lostAttempts;
    const { history } = this.kept;
    const fresh = await history.findByTenantIdAndExecutionId(run.tenantId, run.executionId);
    if (fresh === undefined || fresh.payloadCompacted === true) {
      // the run has no bucket any more: what a dead holder paid for it counts against the limits alone
      // Stryker disable next-line ObjectLiteral: with isUnknown and isTold both falsy, ScoreSpend.charge never reads judge, isUnknown, or isTold
      const nobody = { judge: judge.meta.name, isUnknown: false, isTold: false };
      this.spend.charge([], { ...nobody, lostAttempts });
      await this.#settled(claim, { state: "released", spendMicros: 0, tokens: 0 });
      return "discarded";
    }
    return this.#judged(fresh, judge, claim, lostAttempts);
  }

  async #claimOf(
    run: ExecutionHistoryRecord,
    { judgeHash }: SampleJudge,
  ): Promise<ReflectionScoreClaim | undefined> {
    const { tenantId, executionId, threadId } = run;
    const owner = await ownerFactsOf(this.home.deps, {
      ...{ workflow: run.workflow.name, tenantId, threadId },
    });
    if (owner.isOwnerUnknown === true) return undefined;
    const claimedAt = this.instance.clock.now();
    const claimedUntil = new Date(claimedAt.getTime() + this.#leaseMs);
    const keptUntil = Date.parse(run.endedAt ?? run.startedAt) + this.kept.keptMs;
    return {
      ...{ tenantId, rootExecutionId: executionId, judgeHash, claimId: randomUUID(), threadId },
      ownerId: owner.ownerId,
      claimedAt,
      claimedUntil,
      expiresAt: new Date(Math.max(keptUntil, claimedUntil.getTime())),
    };
  }

  get #leaseMs(): number {
    return this.instance.assembled.reflection?.scoring?.leaseMs ?? 0;
  }

  /** The claim for another whole lease from now. */
  #renewed(claim: ReflectionScoreClaim): Promise<ReflectionScoreClaimed> {
    const claimedAt = this.instance.clock.now();
    const claimedUntil = new Date(claimedAt.getTime() + this.#leaseMs);
    const expiresAt = claim.expiresAt < claimedUntil ? claimedUntil : claim.expiresAt;
    return this.instance.store.claimScore({ ...claim, claimedAt, claimedUntil, expiresAt });
  }

  /** Renews the claims of the run and of the request, each whatever became of the other. */
  #saysAtWork(claim: ReflectionScoreClaim): Promise<unknown> {
    return Promise.allSettled([this.#renewed(claim), this.goesOn()]);
  }

  /** The verdict and its settlement. What a crashed holder spent is not known: each counts as much as this one did. */
  async #judged(
    run: ExecutionHistoryRecord,
    judge: SampleJudge,
    claim: ReflectionScoreClaim,
    lostAttempts: number,
  ): Promise<PairOutcome> {
    const { deps, assembled, env } = this.home;
    const spent: UsageRecord[] = [];
    const loader = criterionLoaderOf(assembled, deps.config.name, env)();
    // production's money: the instance's metrics count each call as it is paid, also one whose verdict is lost
    const turn = { ...traceJudgedTurnOf(run), observer: deps.observer };
    const { clock } = this.instance;
    const lease = { clock, leaseMs: this.#leaseMs, renew: () => this.#saysAtWork(claim) };
    let passed: boolean | undefined;
    let isUnknown = false;
    try {
      const given = await whileHeld(lease, () =>
        judgeVerdictOn(deps, judge.judge, turn, providerOf(this.home), loader, spent),
      );
      passed = given.verdict.passed;
    } catch (error) {
      // a detector of the PII policy that refused, or failed, says what it cost in its error
      if (isPaidError(error)) spent.push(...error.usage);
      isUnknown = isOfUnknownCost(judge, error, spent);
      // no verdict: a refusal of the PII policy, a model that failed. Never the error's text, which may quote the run
      const { executionId, tenantId } = run;
      const text = `a judge gave no verdict on execution ${executionId}`;
      deps.log.warn("reflection.failed", text, { executionId, tenantId });
    }
    const { booked, ...cost } = this.spend.charge(spent, {
      ...{ judge: judge.meta.name, lostAttempts, isUnknown },
      isTold: isToldBy(judge.meta.name, spent),
    });
    const delta = this.#deltaOf(run, booked, passed);
    if (passed === undefined) {
      const state = spent.length === 0 ? "released" : "failed";
      return (await this.#settled(claim, { state, ...cost, delta })) ? "noVerdict" : "discarded";
    }
    const isKept = await this.#settled(claim, { state: "scored", passed, ...cost, delta });
    if (!isKept) return "discarded";
    return passed ? "passed" : "failed";
  }

  #settled(
    { tenantId, rootExecutionId, judgeHash, claimId }: ReflectionScoreClaim,
    end: Omit<ReflectionScoreSettlement, "tenantId" | "rootExecutionId" | "judgeHash" | "claimId">,
  ): Promise<boolean | undefined> {
    return unlessErased(
      this.instance.store.settleScore({ tenantId, rootExecutionId, judgeHash, claimId, ...end }),
    );
  }

  /** What the judge cost, and its verdict, in the bucket of the run's end; none when that bucket has expired. */
  #deltaOf(
    run: ExecutionHistoryRecord,
    booked: JudgeSpendMetrics,
    passed: boolean | undefined,
  ): ReflectionBucketDelta | undefined {
    const settings = this.instance.assembled.reflection;
    if (settings === undefined) return undefined;
    const facts = factsOfRecord(run, { buildId: "unknown", profile: "base" });
    const expiresAt = new Date(facts.endedAt.getTime() + settings.rollupTtlMs);
    const key = bucketKeyOf(facts, facts.endedAt, settings);
    if ("refused" in key || expiresAt <= this.instance.clock.now()) return undefined;
    return {
      ...key,
      rootExecutionId: run.executionId,
      metrics: {
        ...{ ...NO_METRICS, ...booked },
        judgePassedRuns: Number(passed === true),
        judgeFailedRuns: Number(passed === false),
      },
      expiresAt,
      anomalyReservoirPerBucket: 0,
    };
  }
}
