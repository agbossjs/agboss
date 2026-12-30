import { StoredRagCall } from "../../infrastructure/stored-rag-call.js";
import { z } from "zod";
import { canonicalDigest } from "../../trust/canonical.js";
import { CostReport } from "../../finops/cost-report.js";
import {
  StoredGuardrailDecision,
  StoredJudgeVerdict,
  StoredToolCall,
} from "../../infrastructure/stored-record-parts.js";
import type { NodeOutcome } from "../../flow/runtime/node-runner.js";
import { ToolEvalMode } from "../suite/node-case.js";

/**
 * What a recorded step is made of (#863, decision 142): the `NodeOutcome` as the checkpoint keeps it — plain JSON — without what
 * it spent (no replay hands that on) and with what the live step cost, as telemetry. A step is written only when JSON keeps it
 * as it is and a strict shape reads it back unchanged: what either would change without a word is no record, and the step is
 * run live.
 */

/** What a step gave and cost: the outcome, with what it spent and how long it took. */
export interface Stepped {
  readonly outcome: NodeOutcome;
  readonly usd: number;
  readonly tokens: number;
  readonly latencyMs: number;
  /** How many replies of the agent its judges turned down. */
  readonly retries: number;
}

const StoredOutcome = z.strictObject({
  value: z
    .strictObject({
      value: z.unknown(),
      variant: z.string().optional(),
      finish: z.string().optional(),
    })
    .optional(),
  route: z.string().optional(),
  launch: z.array(z.string()).optional(),
  finish: z.strictObject({ output: z.unknown() }).optional(),
  read: z.array(z.string()),
  piiTokens: z.record(z.string(), z.string()).optional(),
  fileTranscripts: z.record(z.string(), z.string()).optional(),
  toolCalls: z.array(StoredToolCall).optional(),
  retrievals: z.array(StoredRagCall).optional(),
  judgeVerdicts: z.array(StoredJudgeVerdict).optional(),
  guardrailDecisions: z.array(StoredGuardrailDecision).optional(),
});

const StoredStep = z.strictObject({
  outcome: StoredOutcome,
  usd: z.number().nonnegative(),
  tokens: z.number().int().nonnegative(),
  latencyMs: z.number().nonnegative(),
  retries: z.number().int().nonnegative(),
});

type StoredStepData = z.infer<typeof StoredStep>;

/** The parts of an outcome no entry keeps: its spend, its approvals, undo entries and calls to `@A2AAgent`s (such a step is never kept) and its mark. */
const UNKEPT: ReadonlySet<string> = new Set([
  "usage",
  "approvals",
  "compensations",
  "a2aCalls",
  "isReplayed",
]);

/** The outcome as it is written: without what it spent and without a mark that it was replayed. */
const writtenOutcomeOf = (outcome: NodeOutcome): Record<string, unknown> =>
  Object.fromEntries(Object.entries(outcome).filter(([key]) => !UNKEPT.has(key)));

const isPlainScalar = (value: unknown): boolean =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  value === undefined ||
  // false for a bigint, a symbol and a function, which it does not take for a number
  Number.isFinite(value);

function isPlainObject(value: object, path: ReadonlySet<object>): boolean {
  return (
    Object.prototype.toString.call(value) === "[object Object]" &&
    !("toJSON" in value) &&
    Object.values(value).every((one) => isPlainData(one, path))
  );
}

/**
 * Whether JSON keeps `value` as it is: texts, flags, finite numbers, lists and objects (a DTO instance is its fields, as the
 * checkpoint keeps it), a property that is `undefined` absent. What JSON would change without a word — a `NaN` or an
 * `Infinity` (written as `null`), a `Map`, a `Set`, a `Date`, a function, a symbol, a hole in a list, an own `toJSON` — is not.
 */
function isPlainData(value: unknown, path: ReadonlySet<object> = new Set()): boolean {
  if (typeof value !== "object") return isPlainScalar(value);
  if (value === null) return true;
  if (path.has(value)) return false;
  const inside = new Set(path).add(value);
  return Array.isArray(value)
    ? value.every((one) => one !== undefined && isPlainData(one, inside))
    : isPlainObject(value, inside);
}

/** The entry's payload for a step, `undefined` when it cannot be written whole and read back the same. */
export function stepPayloadOf(step: Stepped): StoredStepData | undefined {
  const written = {
    outcome: writtenOutcomeOf(step.outcome),
    usd: step.usd,
    tokens: step.tokens,
    latencyMs: step.latencyMs,
    retries: step.retries,
  };
  // JSON must keep it as it is: it is checked first, because what it changes it changes in silence
  if (!isPlainData(written)) return undefined;
  const plain: unknown = JSON.parse(JSON.stringify(written));
  const read = StoredStep.safeParse(plain);
  // the strict check: what the schema keeps is what JSON had, nothing dropped, nothing made up
  return read.success && canonicalDigest(read.data) === canonicalDigest(plain)
    ? read.data
    : undefined;
}

/** A recorded step as this run's: no spend, replayed. */
function replayedOf(stored: StoredStepData): Stepped {
  const { toolCalls, retrievals, judgeVerdicts, guardrailDecisions, ...rest } = stored.outcome;
  return {
    outcome: {
      ...rest,
      ...(toolCalls === undefined ? {} : { toolCalls }),
      ...(retrievals === undefined ? {} : { retrievals }),
      ...(judgeVerdicts === undefined ? {} : { judgeVerdicts }),
      ...(guardrailDecisions === undefined ? {} : { guardrailDecisions }),
      usage: [],
      isReplayed: true,
    },
    usd: stored.usd,
    tokens: stored.tokens,
    latencyMs: stored.latencyMs,
    retries: stored.retries,
  };
}

/**
 * Whether every tool call of the step gave an output. One that failed or timed out did not, and it may have been a one-off: a
 * cache would repeat it, so such a step always runs live (#1923). The same holds for a call that was refused, declined or
 * blocked, or whose arguments were invalid.
 */
const isEveryCallAnswered = (outcome: Pick<NodeOutcome, "toolCalls">): boolean =>
  (outcome.toolCalls ?? []).every((call) => call.output !== undefined);

/** A recorded step as a `Stepped`; `undefined` for anything that is not one this code keeps. */
export function storedStepOf(payload: unknown): Stepped | undefined {
  const read = StoredStep.safeParse(payload);
  if (!read.success) return undefined;
  const step = replayedOf(read.data);
  return isEveryCallAnswered(step.outcome) ? step : undefined;
}

/** What the live step cost: the model calls it made. */
export function costOf(outcome: NodeOutcome): Pick<Stepped, "usd" | "tokens"> {
  const spend = CostReport.fromUsage(outcome.usage ?? []);
  return { usd: Number(spend.totalUsd), tokens: spend.totalTokens };
}

/** The most replies of the agent its judges turned down before one stood. */
export const retriesOf = (outcome: NodeOutcome): number =>
  Math.max(0, ...(outcome.judgeVerdicts ?? []).map((verdict) => verdict.attempt));

/** Whether the step reached outside itself in a way no entry holds: it asked a person, undid something, or an ask of it called a peer. */
const hasOutsideTraces = ({ approvals, compensations, a2aCalls }: NodeOutcome): boolean =>
  [approvals, compensations, a2aCalls].some((made) => made !== undefined && made.length > 0);

/**
 * Whether a live step is worth keeping: it answered, it asked nothing of a person, undid nothing, called no `@A2AAgent`
 * from the code of its asks (#1609: what the peer did would be skipped), called no live tool, each of
 * its tool calls gave an output (none failed or timed out), and every tool that ran in it is declared `read-only` (#1459): a
 * step that ran any other (idempotent, at-least-once, or one this suite does not know) is never replayed, so its effect is
 * never skipped.
 */
export function isRecordable(
  step: Stepped,
  toolEvalMode: ToolEvalMode | undefined,
  readOnlyTools: ReadonlySet<string>,
): boolean {
  const { outcome } = step;
  return (
    toolEvalMode !== ToolEvalMode.Live &&
    isEveryCallAnswered(outcome) &&
    (outcome.toolCalls ?? []).every((call) => readOnlyTools.has(call.step.component.name)) &&
    !hasOutsideTraces(outcome) &&
    stepPayloadOf(step) !== undefined
  );
}
