import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";
import type { PauseAnswerRecord } from "../../flow/runtime/execution-record.js";
import type { ExecutionStepRecord } from "../../flow/runtime/step-records.js";
import { PauseResolution } from "../../infrastructure/pause-record.js";
import { MiningBucket } from "./mine-types.js";

/** One signal an execution gave: its bucket and its name (component names and codes). */
export interface Signal {
  readonly bucket: MiningBucket;
  readonly signal: string;
  /** For a judge-human disagreement: what the people said (`negative-feedback`, `<target>:decline`). */
  readonly humans?: readonly string[];
}

/** The pauses and steps of an execution and of every child below it. */
function treeParts(record: ExecutionHistoryRecord): {
  readonly pauses: readonly PauseAnswerRecord[];
  readonly steps: readonly ExecutionStepRecord[];
} {
  const pauses: PauseAnswerRecord[] = [...record.pauses];
  const steps: ExecutionStepRecord[] = [...record.steps];
  const walk = (children: ExecutionHistoryRecord["children"]): void => {
    for (const child of children) {
      pauses.push(...child.pauses);
      steps.push(...child.steps);
      walk(child.children);
    }
  };
  walk(record.children);
  return { pauses, steps };
}

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** How a person answered a tool approval: declined, edited the call, or neither. */
function correctionOf(pause: PauseAnswerRecord): "decline" | "edit" | undefined {
  const answered =
    pause.resolution === PauseResolution.Replied || pause.resolution === PauseResolution.Decided;
  if (!answered || pause.toolCall === undefined || !isPlain(pause.decision)) return undefined;
  if (pause.decision.approved === false) return "decline";
  return pause.decision.overrideInput === undefined ? undefined : "edit";
}

/** The judges that passed their reply at its last attempt, by judge and node. */
function passingJudges(steps: readonly ExecutionStepRecord[]): readonly string[] {
  const names = new Set<string>();
  for (const { step, judgeVerdicts } of steps) {
    const last = new Map<string, boolean>();
    for (const verdict of judgeVerdicts) last.set(verdict.judge.name, verdict.passed);
    for (const [judge, passed] of last) if (passed) names.add(`${step.component.name}/${judge}`);
  }
  return [...names];
}

/** The incidents of the steps: retries, guardrail blocks, `.onError` fallbacks. */
function incidentsOf(steps: readonly ExecutionStepRecord[]): readonly string[] {
  const found = new Set<string>();
  for (const { step, judgeVerdicts, guardrailDecisions, error } of steps) {
    const node = step.component.name;
    if (judgeVerdicts.some((verdict) => !verdict.passed && verdict.isCallFailure !== true))
      found.add(`judge-retry:${node}`);
    for (const decision of guardrailDecisions)
      if (decision.isBlocked && decision.isCallFailure !== true)
        found.add(`guardrail-block:${decision.guardrail.name}`);
    if (error !== undefined) found.add(`error-fallback:${node}:${error.code}`);
  }
  return [...found];
}

/** Everything an execution says, as signals; none for an execution that gave none. */
export function signalsOf(record: ExecutionHistoryRecord): readonly Signal[] {
  const { pauses, steps } = treeParts(record);
  const signals: Signal[] = [];
  const isNegative = record.feedback.some((entry) => entry.score < 0);
  if (isNegative) signals.push({ bucket: MiningBucket.NegativeFeedback, signal: "feedback" });
  const corrections = new Set<string>();
  for (const pause of pauses) {
    const correction = correctionOf(pause);
    if (correction !== undefined) corrections.add(`${pause.target}:${correction}`);
  }
  for (const signal of corrections)
    signals.push({ bucket: MiningBucket.ToolApprovalCorrection, signal });
  const humans = [...(isNegative ? ["negative-feedback"] : []), ...corrections];
  if (humans.length > 0)
    for (const judge of passingJudges(steps))
      signals.push({ bucket: MiningBucket.JudgeHumanDisagreement, signal: judge, humans });
  for (const signal of incidentsOf(steps)) signals.push({ bucket: MiningBucket.Incident, signal });
  if (record.error !== undefined)
    signals.push({ bucket: MiningBucket.Incident, signal: `failure:${record.error.code}` });
  return signals;
}
