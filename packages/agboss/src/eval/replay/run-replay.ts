import { usd } from "../../units/index.js";
import { z } from "zod";
import { RunSchema } from "../run/read-report.js";
import type { EvalCheckResult, EvalRunResult } from "../run/report.js";
import { replayedOrLive, type EvalReplay, type ReplayAsk } from "./session.js";

/**
 * A whole run of a case of a suite of one node through the replay cache (#863): the node, its checks and its
 * variants, satisfied from a fresh entry when the case as written, the run's index, the profile, the chaos and the
 * node's whole manifest (its code with its closure, its prompt, its model and the endpoints it is reached at, the
 * `@agboss/core` and the lockfile, its tools' and knowledge bases' identity) are the same. A replayed run spends
 * nothing now — its cost is `replayedFrom`, telemetry — and says `isReplayed`, so coverage never counts it as a live
 * visit. A run that ended in an error of the execution is never recorded: a rate limit is not a result.
 */

/** Where in a suite a run is asked for. */
export interface RunReplayAsk {
  readonly replay: EvalReplay;
  readonly suite: string;
  readonly caseName: string;
  /** 1..k. */
  readonly run: number;
  readonly variantIndex?: number;
}

const StoredRunSchema: z.ZodType<EvalRunResult> = RunSchema;

/** One run of a case as the replay cache keeps it; `undefined` for anything that is not one. */
function runResultOf(value: unknown): EvalRunResult | undefined {
  const read = StoredRunSchema.safeParse(value);
  return read.success ? read.data : undefined;
}

const unspent = (check: EvalCheckResult): EvalCheckResult => {
  const { spentUsd, spentTokens, ...rest } = check;
  return {
    ...rest,
    isReplayed: true,
    ...(spentUsd === undefined ? {} : { replayedUsd: spentUsd }),
    ...(spentTokens === undefined ? {} : { replayedTokens: spentTokens }),
  };
};

/** The run as this run's: its own number, no spend, what it had cost kept apart. */
function replayedOf(stored: EvalRunResult, run: number, recordedAt: string): EvalRunResult {
  const { executionTokens, ...rest } = stored;
  const tokens = executionTokens ?? 0;
  return {
    ...rest,
    run,
    checks: stored.checks.map(unspent),
    executionUsd: usd(0),
    judgeUsd: usd(0),
    totalUsd: usd(0),
    executionTokens: 0,
    isReplayed: true,
    replayedFrom: {
      executionUsd: stored.executionUsd,
      judgeUsd: stored.judgeUsd,
      totalUsd: stored.totalUsd,
      executionTokens:
        tokens + stored.checks.reduce((sum, check) => sum + (check.spentTokens ?? 0), 0),
      recordedAt,
    },
  };
}

/** What a run of a case is asked of the session: its key, its manifest, what its payload is and what it costs. */
export function runAskOf(ask: RunReplayAsk): ReplayAsk<EvalRunResult> {
  const identity = ask.replay.caseIdentityOf(ask.suite, ask.caseName);
  return {
    // a case whose identity cannot be established is never replayed
    keyParts:
      identity === undefined
        ? undefined
        : {
            kind: "run",
            suite: ask.suite,
            caseName: ask.caseName,
            caseIdentity: identity,
            judge: null,
            artifacts: null,
            node: null,
            stepInputDigest: null,
            runIndex: ask.run,
            variantIndex: ask.variantIndex ?? null,
            visitNumber: 1,
            copyNumber: null,
            itemIndex: null,
            quorumGroup: null,
          },
    manifest: ask.replay.manifestOfNode(ask.suite),
    decision: { kind: "run", suite: ask.suite, caseName: ask.caseName, run: ask.run },
    // a recorded value is a live run: an entry that says it was replayed was not written by this code
    payloadOf: (payload) => {
      const read = runResultOf(payload);
      return read === undefined || read.isReplayed === true ? undefined : read;
    },
    costOf: (value) => ({
      usd: Number(value.totalUsd),
      tokens:
        (value.executionTokens ?? 0) +
        value.checks.reduce((sum, check) => sum + (check.spentTokens ?? 0), 0),
    }),
    isRecordable: (value) => value.error === undefined,
  };
}

/** The run, replayed or live. */
export async function runThroughReplay(
  ask: RunReplayAsk,
  live: () => Promise<EvalRunResult>,
): Promise<EvalRunResult> {
  const done = await replayedOrLive(ask.replay, runAskOf(ask), live);
  return done.isReplayed ? replayedOf(done.value, ask.run, done.recordedAt) : done.value;
}
