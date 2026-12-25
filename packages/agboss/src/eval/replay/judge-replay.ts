import { z } from "zod";
import { canonicalDigest, SurfaceError } from "../../trust/canonical.js";
import { storedUsd } from "../../finops/cost-report.js";
import { usd } from "../../units/index.js";
import { CheckStatus } from "../suite/checks.js";
import { EvalCheckKind, type EvalCheckResult } from "../run/report.js";
import type { JudgedArtifacts } from "../run/judged-snapshot.js";
import type { EvalReplay, ReplayingAttempt } from "./session.js";
import { replayedOrLive } from "./session.js";

/**
 * A model judge's verdict through the replay cache (#863, decisions 34 and 77): when the judge's manifest (its
 * surface, `coreVersion`, `lockfileDigest`, the resolved endpoints of its model and every fallback hop) and every
 * artifact it was shown (the output, the task, the tool calls, the retrievals, the history, the finish) are
 * unchanged, in the same run of the case, a fully cached case costs `$0` of judge spend. Keyed by the run (and the
 * variant), so the verdicts of `1..k` runs are `k` samples, never one reused. A verdict is recorded only when the
 * judge gave one: a judge that threw, or judged a turn it does not judge, is run again.
 */

/** Where in a run a judge's verdict is asked for. */
export interface JudgeReplayAsk {
  readonly replay: EvalReplay;
  readonly suite: string;
  readonly caseName: string;
  readonly run: number;
  readonly variantIndex?: number;
  /** The attempt the verdict is of, when it has boundaries of its own (#884). */
  readonly attempt?: ReplayingAttempt | undefined;
}

/** The value as JSON keeps it: a DTO instance is its fields, a date its text — what a judge was shown, as plain data. */
const plainOf = (value: unknown): unknown => {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  return parsed;
};

/**
 * What the judge was shown, as one digest — the fields of `input` its handler reads, the tool calls and retrievals
 * without their timestamps. A value the canonical form cannot say (a cycle, a `NaN`) has none: the judge runs live.
 */
export function judgedArtifactsDigestOf(turn: JudgedArtifacts): string | undefined {
  try {
    return canonicalDigest(
      plainOf({
        finish: turn.finish?.name ?? null,
        output: turn.output,
        task: turn.task,
        toolCalls: turn.toolCalls.map((call) => ({
          tool: call.step.component.name,
          node: call.step.nodeId,
          visit: call.step.visitNumber,
          iteration: call.step.toolLoopIteration ?? null,
          input: call.input,
          output: call.output ?? null,
          status: call.status,
          error: call.error?.code ?? null,
          isResultTruncated: call.isResultTruncated,
        })),
        retrievals: turn.retrievals.map((one) => ({
          rag: one.rag,
          query: one.query,
          results: one.results,
          mode: one.mode,
          agent: one.agent,
          callId: one.callId ?? null,
        })),
        history: turn.history,
      }),
    );
  } catch (error) {
    // a value that has no plain form (a cycle, a bigint) or no canonical one has no digest; any other failure is not hidden
    if (error instanceof SurfaceError || error instanceof TypeError) return undefined;
    throw error;
  }
}

const Stored = z.strictObject({
  check: z.string(),
  kind: z.literal(EvalCheckKind.Judge),
  status: z.enum([CheckStatus.Passed, CheckStatus.Failed]),
  reason: z.string().optional(),
  metrics: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional(),
  spentUsd: storedUsd.optional(),
  spentTokens: z.number().int().nonnegative().optional(),
});

/** A recorded verdict as a check result; `undefined` for anything that is not a verdict this code wrote. */
export function storedVerdictOf(payload: unknown): EvalCheckResult | undefined {
  const read = Stored.safeParse(payload);
  return read.success ? read.data : undefined;
}

/** A replayed verdict spends nothing now: its original cost is kept apart, as telemetry. */
const replayedOf = (stored: EvalCheckResult): EvalCheckResult => {
  const { spentUsd, spentTokens, ...rest } = stored;
  return {
    ...rest,
    isReplayed: true,
    ...(spentUsd === undefined ? {} : { replayedUsd: usd(Number(spentUsd)) }),
    ...(spentTokens === undefined ? {} : { replayedTokens: spentTokens }),
  };
};

/** The verdicts that were the judge's own, as opposed to a failure to give one. */
const verdicts = new WeakSet<EvalCheckResult>();

/** Marks a check result as a verdict the judge gave: the only kind that is recorded. */
export const markVerdict = (result: EvalCheckResult): EvalCheckResult => {
  verdicts.add(result);
  return result;
};

/**
 * The judge's check result: replayed from a fresh entry for this very judge, run, case and artifacts, else
 * `live()`, recorded when it is a verdict.
 */
export async function judgeThroughReplay(
  ask: JudgeReplayAsk,
  judge: string,
  turn: JudgedArtifacts,
  live: () => Promise<EvalCheckResult>,
): Promise<EvalCheckResult> {
  const artifacts = judgedArtifactsDigestOf(turn);
  const { replay } = ask;
  const identity = replay.caseIdentityOf(ask.suite, ask.caseName);
  // what cannot be keyed — a case or a turn with no identity — is never replayed
  const isKeyed = artifacts !== undefined && identity !== undefined;
  const done = await replayedOrLive(
    replay,
    {
      keyParts: isKeyed
        ? {
            kind: "judge",
            suite: ask.suite,
            caseName: ask.caseName,
            caseIdentity: identity,
            judge,
            artifacts,
            node: null,
            stepInputDigest: null,
            runIndex: ask.run,
            variantIndex: ask.variantIndex ?? null,
            visitNumber: null,
            copyNumber: null,
            itemIndex: null,
            quorumGroup: null,
          }
        : undefined,
      manifest: isKeyed ? replay.manifestOfJudge(ask.suite, judge) : undefined,
      decision: { kind: "judge", suite: ask.suite, caseName: ask.caseName, run: ask.run, judge },
      payloadOf: storedVerdictOf,
      costOf: (value) => ({ usd: Number(value.spentUsd ?? 0), tokens: value.spentTokens ?? 0 }),
      isRecordable: (value) => verdicts.has(value),
      attempt: ask.attempt,
    },
    live,
  );
  return done.isReplayed ? replayedOf(done.value) : done.value;
}
