import type { ErrorRecord } from "../../core/error-record.js";
import type { GuardrailSide } from "../../components/policy-decorators.js";
import type { JudgeMetrics } from "../../components/judge-decorators.js";
import { CostReport, type UsageRecord } from "../../finops/usage.js";
import { versionOf } from "../../turns/index.js";
import type { DecisionRecord } from "../../finops/feature-answer.js";
import type { StepRecord } from "../context/execution-context.js";
import type { MixedEffects } from "./compensation/foreign-effects.js";
import { bareRecordOf, ComponentKind, type ComponentRecord } from "./records.js";

/**
 * The steps of an execution (#395 C3): one record per visit of a node, in the order the visits
 * ended — which step it was, a hash of what it read, what its judges and guardrails decided, what it
 * spent and when — `result.record.steps`, masked like the rest of the record.
 */

/**
 * A media part sent unmasked to a decision model under PII policies (#1703): its media type, the model
 * and the cost caller. Never its bytes or its file name.
 */
export interface MediaSentRecord {
  readonly mediaType: string;
  readonly model: string;
  /** The provider's `name` that was sent it; absent when the call did not go through a provider chain. */
  readonly provider?: string;
  readonly caller: string;
}

/** One judge's verdict on one reply of an agent's visit. */
export interface JudgeVerdictRecord {
  readonly judge: ComponentRecord;
  /** The reply it judged: the agent's retries before it, 0 for its first reply. */
  readonly attempt: number;
  readonly passed: boolean;
  /** Why it failed the reply; `undefined` when it passed. */
  readonly reason?: string;
  readonly metrics?: JudgeMetrics;
  /** The judge's call failed after its media was sent: no verdict was given, `passed` and `reason` only say so (#1703). */
  readonly isCallFailure?: true;
  /** The media parts its decision calls sent unmasked under PII policies (audit); absent when none. */
  readonly media?: readonly MediaSentRecord[];
}

/** One guardrail's decision on what a model of the visit read or answered. */
export interface GuardrailDecisionRecord {
  readonly guardrail: ComponentRecord;
  readonly side: GuardrailSide;
  readonly isBlocked: boolean;
  /** P(yes) of its question; a code guardrail's is 0 for a pass, 1 for a block. Absent when the call failed: no answer was given. */
  readonly probability?: number;
  /** The guardrail's model call failed after its media was sent (it blocked, closed): no decision was made (#1703). */
  readonly isCallFailure?: true;
  /** The media parts its decision call sent to a model (audit, #1703); absent when none. */
  readonly media?: readonly MediaSentRecord[];
}

/** A guardrail's outcome as the step's record keeps it. */
export const guardrailDecisionOf = (
  name: string,
  side: GuardrailSide,
  outcome: {
    readonly isBlocked: boolean;
    readonly probability: number;
    readonly media?: readonly MediaSentRecord[];
  },
): GuardrailDecisionRecord => ({
  guardrail: bareRecordOf(name, ComponentKind.Guardrail),
  side,
  isBlocked: outcome.isBlocked,
  probability: outcome.probability,
  ...(outcome.media === undefined || outcome.media.length === 0
    ? {}
    : { media: [...outcome.media] }),
});

/** A model guardrail's call that failed after its media was sent: it blocks, fail closed, but gave no answer. */
export const failedGuardrailCallOf = (
  name: string,
  side: GuardrailSide,
  media: readonly MediaSentRecord[],
): GuardrailDecisionRecord => ({
  guardrail: bareRecordOf(name, ComponentKind.Guardrail),
  side,
  isBlocked: true,
  isCallFailure: true,
  media: [...media],
});

/**
 * Why the undo action of a side path did not run (#1621): it would have undone what another execution did under the same business
 * key. Names and ids only.
 */
export interface UndoSkippedRecord extends MixedEffects {
  /** The step the action would have undone. */
  readonly compensated: StepRecord;
}

/** One visit of a node, as the execution record keeps it. */
export interface ExecutionStepRecord {
  /** The visit: its component, node, visit, copy and item. */
  readonly step: StepRecord;
  /**
   * A stable hash of what the visit read — its input fields, hashed the way a recorded model call
   * is matched (`versionOf` of their stable JSON): one input, one hash, on every machine.
   */
  readonly inputHash: string;
  /**
   * What the visit decided, the same for the same decision on every machine (#401 PR 5, S2 Q4):
   * `route:<node>` for a router's choice, `launch:<node>,…` for the routes it launched,
   * `variant:<class>` for an answer of a `oneOf` output, else `answer:<hash>` of its value; none for
   * a visit that gave nothing (a failure, a finish). Never a value itself: an answer is only its
   * hash, a route and a variant are component and class names. What the Mesh Hub's radar counts.
   */
  readonly decision?: string;
  /**
   * Each `decide` call of the visit over a feature set (#1703), in call order: the set, its version, the model and
   * every feature's answer with the feature's version. Absent when the visit asked none; it lives in the step's blob,
   * so compaction and erasure cover it. Never a cost: `spend` is money only.
   */
  readonly decisions?: readonly DecisionRecord[];
  /** Its agent's judges' verdicts, in the order they judged; empty for any other step. */
  readonly judgeVerdicts: readonly JudgeVerdictRecord[];
  /** Its guardrails' decisions, in the order they decided. */
  readonly guardrailDecisions: readonly GuardrailDecisionRecord[];
  /** What the visit spent: its model calls, its tools' and services' spend. */
  readonly spend: CostReport;
  /** When it started and ended (ISO 8601, the application's `Clock`). */
  readonly startedAt: string;
  readonly endedAt: string;
  /** The failure an `.onError` side path took; `undefined` for a visit that succeeded. */
  readonly error?: ErrorRecord;
  /** An eval's replay (#863) answered the visit from the cache: no model ran, `spend` is empty; absent for a live visit. */
  readonly isReplayed?: true;
  /** The visit is of an undo action that did not run (#1621), and why; absent for every other visit. */
  readonly undoSkipped?: UndoSkippedRecord;
}

/** What a visit's step record is made of. */
export interface VisitedStep {
  readonly step: StepRecord;
  readonly input: unknown;
  readonly decision?: string;
  readonly usage: readonly UsageRecord[];
  readonly judgeVerdicts?: readonly JudgeVerdictRecord[] | undefined;
  readonly guardrailDecisions?: readonly GuardrailDecisionRecord[] | undefined;
  readonly startedAt: Date;
  readonly endedAt: Date;
  readonly error?: ErrorRecord;
  readonly isReplayed?: true | undefined;
  readonly undoSkipped?: UndoSkippedRecord | undefined;
}

/** The visit's `decisions` (#1703): one per `decide` call over a feature set, none for a visit that asked none. */
const decisionsPartOf = (
  usage: readonly UsageRecord[],
): { readonly decisions?: DecisionRecord[] } => {
  const decisions = usage.flatMap((record) =>
    record.decision === undefined ? [] : [record.decision],
  );
  return decisions.length === 0 ? {} : { decisions };
};

/** The record of one visit. */
export const executionStepRecordOf = (visited: VisitedStep): ExecutionStepRecord => ({
  step: visited.step,
  inputHash: versionOf(visited.input ?? null),
  ...(visited.decision === undefined ? {} : { decision: visited.decision }),
  judgeVerdicts: [...(visited.judgeVerdicts ?? [])],
  guardrailDecisions: [...(visited.guardrailDecisions ?? [])],
  ...decisionsPartOf(visited.usage),
  spend: CostReport.fromUsage(visited.usage),
  startedAt: visited.startedAt.toISOString(),
  endedAt: visited.endedAt.toISOString(),
  ...(visited.error === undefined ? {} : { error: visited.error }),
  ...(visited.isReplayed === true ? { isReplayed: true as const } : {}),
  ...(visited.undoSkipped === undefined ? {} : { undoSkipped: visited.undoSkipped }),
});
