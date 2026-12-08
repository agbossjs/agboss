import { z } from "zod";
import {
  RagCallMode,
  type RagCallRecord,
  type RetrievalTree,
} from "../../flow/runtime/rag-calls.js";
import { ComponentKind, type ComponentRecord } from "../../flow/runtime/records.js";
import type { ToolCallRecord } from "../../flow/runtime/tool-calls.js";
import { ExecutionHistoryStatus } from "../../infrastructure/execution-history.repository.js";
import type { EvalJudgedSnapshot } from "../run/judged-snapshot.js";
import type { EvalRunReport } from "../run/report.js";
import { TRACE_SCORE_KIND } from "../score/score-types.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";

/**
 * Input readers for `agboss eval calibrate --live` (#871 AC3, decision 107): extract recorded
 * masked judge inputs from a saved run artifact (`EvalRunResult.judged`) or an `agboss executions
 * export` JSONL file, failing closed when judge inputs are absent or compacted.
 */

/** One run extracted from a saved report with its recorded `EvalJudgedSnapshot`. */
export interface LiveReportInput {
  readonly caseName: string;
  readonly run: number;
  readonly runId: string;
  readonly executionId: string;
  readonly judged: EvalJudgedSnapshot;
  readonly tenant?: unknown;
  readonly execution?: unknown;
}

/** Extracted live inputs from a report, or the runs missing `judged` (fail closed). */
export type LiveReportInputsRead =
  | { readonly kind: "ready"; readonly items: readonly LiveReportInput[] }
  | {
      readonly kind: "missing-judged";
      readonly missing: readonly { readonly caseName: string; readonly run: number }[];
    };

/** The fields of an exported `ExecutionHistoryRecord` needed by `--live --traces`. */
export interface LiveTraceRecord {
  readonly executionId: string;
  readonly tenantId: string;
  readonly threadId: string;
  readonly status: ExecutionHistoryStatus;
  readonly workflow: { readonly name: string };
  readonly start: { readonly name: string };
  readonly finish?: ComponentRecord;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly contexts: {
    readonly tenant: Record<string, unknown>;
    readonly execution: Record<string, unknown>;
  };
  readonly toolCalls: readonly ToolCallRecord[];
  readonly retrievals?: readonly RagCallRecord[];
  readonly children: readonly RetrievalTree[];
  readonly payloadCompacted?: boolean;
}

/** Parsed exported execution records for `--live --traces`, or why inputs cannot be judged. */
export type LiveTraceRecordsRead =
  | { readonly kind: "read"; readonly records: readonly LiveTraceRecord[] }
  | { readonly kind: "no-judged"; readonly reason: string }
  | { readonly kind: "invalid"; readonly line: number; readonly reason: string };

const text = z.string().min(1);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isToolCall = (v: unknown): boolean =>
  isObj(v) &&
  isObj(v.step) &&
  isObj(v.step.component) &&
  typeof v.step.component.name === "string" &&
  typeof v.step.nodeId === "string" &&
  typeof v.step.visitNumber === "number" &&
  typeof v.status === "string";

const isRagCall = (v: unknown): boolean =>
  isObj(v) &&
  typeof v.rag === "string" &&
  typeof v.query === "string" &&
  Array.isArray(v.results) &&
  Object.values(RagCallMode).includes(v.mode as RagCallMode) &&
  typeof v.agent === "string" &&
  typeof v.turnIndex === "number";

const isRetrievalTree = (v: unknown): boolean =>
  isObj(v) && Array.isArray(v.retrievals) && Array.isArray(v.children);

const FinishSchema: z.ZodType<ComponentRecord> = z
  .looseObject({
    name: text,
    kind: z.enum(ComponentKind).optional(),
    promptHash: z.string().optional(),
    schemaHash: z.string().optional(),
  })
  .transform((raw) => ({
    name: raw.name,
    kind: raw.kind ?? ComponentKind.WorkflowFinish,
    promptHash: raw.promptHash,
    schemaHash: raw.schemaHash,
  }));

const RecordShapeSchema: z.ZodType<LiveTraceRecord> = z.looseObject({
  executionId: text,
  tenantId: text,
  threadId: text,
  status: z.enum(ExecutionHistoryStatus),
  workflow: z.looseObject({ name: text }),
  start: z.looseObject({ name: text }),
  finish: FinishSchema.optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  contexts: z.looseObject({
    tenant: z.record(z.string(), z.unknown()),
    execution: z.record(z.string(), z.unknown()),
  }),
  toolCalls: z.array(z.custom<ToolCallRecord>(isToolCall)),
  retrievals: z.array(z.custom<RagCallRecord>(isRagCall)).optional(),
  children: z.array(z.custom<RetrievalTree>(isRetrievalTree)),
  payloadCompacted: z.boolean().optional(),
});

function reportItemOf(
  caseName: string,
  run: number,
  executionId: string | undefined,
  judged: EvalJudgedSnapshot,
  written: { readonly tenant?: unknown; readonly execution?: unknown } | undefined,
): LiveReportInput {
  const runId = `${caseName}#${String(run)}`;
  return {
    caseName,
    run,
    runId,
    executionId: executionId ?? runId,
    judged,
    ...(written?.tenant === undefined ? {} : { tenant: written.tenant }),
    ...(written?.execution === undefined ? {} : { execution: written.execution }),
  };
}

/** Extracts judge inputs from `report`, failing closed if any finished run lacks `judged`. */
export function liveReportInputsOf(
  report: EvalRunReport,
  suiteMeta?: EvalSuiteMeta,
): LiveReportInputsRead {
  const casesByName = new Map((suiteMeta?.cases ?? []).map((one) => [one.name, one]));
  const items: LiveReportInput[] = [];
  const missing: { readonly caseName: string; readonly run: number }[] = [];
  for (const found of report.cases) {
    const written = casesByName.get(found.name);
    for (const result of found.runResults) {
      if (result.error !== undefined) continue;
      if (result.judged === undefined) {
        missing.push({ caseName: found.name, run: result.run });
        continue;
      }
      items.push(reportItemOf(found.name, result.run, result.executionId, result.judged, written));
    }
  }
  return missing.length > 0 ? { kind: "missing-judged", missing } : { kind: "ready", items };
}

/** Parses one JSONL line for `--live --traces`. */
function parseTraceLine(
  raw: string,
  line: number,
):
  | { readonly kind: "record"; readonly record: LiveTraceRecord }
  | { readonly kind: "skip" }
  | { readonly kind: "no-judged"; readonly reason: string }
  | { readonly kind: "invalid"; readonly line: number; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "invalid", line, reason: "not JSON" };
  }
  if (!isObj(parsed)) return { kind: "invalid", line, reason: "expected a JSON object" };
  if (parsed.kind === TRACE_SCORE_KIND)
    return {
      kind: "no-judged",
      reason:
        "score-traces files hold verdicts only, not judge inputs: pass an `agboss executions export` file for --live --traces, or omit --live",
    };
  const checked = RecordShapeSchema.safeParse(parsed);
  if (!checked.success)
    return { kind: "invalid", line, reason: "not an exported execution record" };
  const record = checked.data;
  if (record.status !== ExecutionHistoryStatus.Finished) return { kind: "skip" };
  if (record.payloadCompacted === true || record.finish === undefined)
    return {
      kind: "no-judged",
      reason: `execution ${record.executionId} has compacted or missing finish payload: nothing for the judge to read`,
    };
  return { kind: "record", record };
}

/** Parses an `agboss executions export` JSONL file for `--live --traces`, failing closed on verdict-only or compacted lines. */
export function liveTraceRecordsOf(content: string): LiveTraceRecordsRead {
  const records: LiveTraceRecord[] = [];
  for (const [index, raw] of content.split("\n").entries()) {
    if (raw.trim() === "") continue;
    const one = parseTraceLine(raw, index + 1);
    if (one.kind === "invalid" || one.kind === "no-judged") return one;
    if (one.kind === "record") records.push(one.record);
  }
  return { kind: "read", records };
}
