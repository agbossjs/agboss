import { z } from "zod";
import type { HistoryTurn } from "../../flow/runtime/history.js";
import type { RagCallRecord } from "../../flow/runtime/rag-calls.js";
import { ComponentKind, bareRecordOf } from "../../flow/runtime/records.js";
import { RagCallMode } from "../../flow/runtime/rag-calls.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { NO_OBSERVABILITY_MASK, type ObservabilityMask } from "../../pii/observability-mask.js";
import type { JudgedTurn } from "./judge-check.js";

/**
 * What a judge was shown of a run, kept in the run artifact (`EvalRunResult.judged`, #871, decision 107): the masked task line,
 * the finish and its output as the judge's model reads them, the last turn's tool calls, the retrievals of every turn and the
 * thread's history — all of them stored values, never a raw sensitive one. It is what lets `agboss eval rescore-baseline` and a
 * live recalibration run a judge again with no agent run. JSON-plain: what is read back is what the judge was shown.
 */
export interface EvalJudgedSnapshot {
  /** The last turn's start line, masked. */
  readonly task: string;
  /** The name of the finish the last turn ended at. */
  readonly finish?: string;
  /** The finish's output as the judge was shown it, masked. */
  readonly output?: unknown;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly retrievals: readonly RagCallRecord[];
  readonly history: readonly HistoryTurn[];
}

/** The part of a judged turn a verdict's identity rests on: what the replay cache keys a verdict by. */
export type JudgedArtifacts = Pick<
  JudgedTurn,
  "finish" | "output" | "task" | "toolCalls" | "retrievals" | "history"
>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A tool call as far as a judge's digest and a custom judge read it: its step names the tool and the visit. */
const isToolCall = (value: unknown): boolean => {
  if (!isObject(value) || !isObject(value.step)) return false;
  const { component } = value.step;
  return (
    isObject(component) &&
    typeof component.name === "string" &&
    typeof value.step.nodeId === "string" &&
    typeof value.step.visitNumber === "number" &&
    typeof value.status === "string"
  );
};

/** The schema of `judged` as an artifact keeps it. */
export const JudgedSnapshotSchema: z.ZodType<EvalJudgedSnapshot> = z.looseObject({
  task: z.string(),
  finish: z.string().optional(),
  output: z.unknown().optional(),
  toolCalls: z.array(z.custom<ToolCallRecord>(isToolCall)),
  retrievals: z.array(
    z.custom<RagCallRecord>(
      (value) =>
        isObject(value) &&
        typeof value.rag === "string" &&
        typeof value.query === "string" &&
        Array.isArray(value.results) &&
        Object.values(RagCallMode).includes(value.mode as RagCallMode) &&
        typeof value.agent === "string" &&
        typeof value.turnIndex === "number",
    ),
  ),
  history: z.array(z.strictObject({ start: z.string(), finish: z.string() })),
});

/** The value as the artifact will keep it: JSON, so what a judge reads back is what it was shown. */
const plainOf = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The snapshot of the turn a judge judged, through the application's mask: the task, the output and the history are the stored
 * values already; the tool calls and the retrievals are real values, so every string in them goes through the observability
 * mask, as the run's trace does.
 */
export async function judgedSnapshotOf(
  turn: JudgedTurn,
  mask: ObservabilityMask | undefined,
): Promise<EvalJudgedSnapshot> {
  const masked = async <T>(value: T): Promise<T> =>
    (await (mask ?? NO_OBSERVABILITY_MASK).value(value)) as T;
  return plainOf({
    task: turn.task,
    ...(turn.finish === undefined ? {} : { finish: turn.finish.name }),
    ...(turn.output === undefined ? {} : { output: turn.output }),
    toolCalls: await masked(turn.toolCalls),
    retrievals: await masked(turn.retrievals),
    history: turn.history,
  });
}

/** The artifacts a judge is shown, from a snapshot: enough for the replay key, and for a judge that reads them. */
export function judgedArtifactsOf(snapshot: EvalJudgedSnapshot): JudgedArtifacts {
  return {
    finish:
      snapshot.finish === undefined
        ? undefined
        : bareRecordOf(snapshot.finish, ComponentKind.WorkflowFinish),
    output: snapshot.output,
    task: snapshot.task,
    toolCalls: snapshot.toolCalls,
    retrievals: snapshot.retrievals,
    history: snapshot.history,
  };
}
