import { isDeepStrictEqual } from "node:util";
import { isWalkable } from "../dto/plain.js";
import type { DtoClass } from "../dto/types.js";
import { isRedactedFile, ShadowFileStubs } from "../eval/shadow/shadow-files.js";
import { transcriptsOf } from "../eval/shadow/shadow-replay-world.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import type { OutdatedValueRecord, ScopeValueRecord } from "../flow/runtime/records.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { MASK_FAILED } from "../pii/detector-timeout.js";
import { PARTLY_HIDDEN, PLACEHOLDER_FORM, TOKEN_FORM } from "../pii/mask-forms.js";
import { SUMMARY } from "./fork-hidden.js";
import type { ForkRehydrated } from "./fork-types.js";
import { createSurrogates, surrogateSaltOf, type Surrogates } from "../pii/surrogate/index.js";

/**
 * A masked record as a fork runs on it (#1621, #885, #1586): each PII token and placeholder a format-valid surrogate —
 * the same one wherever the record holds it — and each file a stub of its media type. What no surrogate can stand for
 * (a mask that failed, a part of a text, a field kept as its summary) stays, and the fork says so (`hasRedactedFields`).
 */

/** A record ready to be forked, with the transcriptions of its files. */
export interface ForkableRecord {
  readonly record: ExecutionHistoryRecord;
  readonly fileTranscripts: Readonly<Record<string, string>>;
}

type Graph = Pick<RuntimeGraph, "nodes" | "dtos">;

/** The surrogates of a record's execution: every value of one source is replaced by the same engine. */
export const surrogatesOf = (record: ExecutionHistoryRecord): Surrogates =>
  createSurrogates({
    salt: surrogateSaltOf(record.application.name),
    tenantId: record.tenantId,
    traceId: record.executionId,
  });

/**
 * The DTO of a scope value, or of each item of a list: the slot is its class name, a `oneOf`'s its variant's. The items of a list
 * of several classes do not say which they are: what a mask hid in them is found by its form alone.
 */
const dtoOfValue = (graph: Graph, value: ScopeValueRecord): DtoClass | undefined =>
  graph.dtos.get((value.variant ?? value.slot).replace(/^list:/, ""));

/** The DTO a start takes; none for a start that takes nothing or a map of fields. */
function dtoOfStart(graph: Graph, start: string): DtoClass | undefined {
  const declaration = graph.nodes.get(start)?.declaration;
  const input: unknown =
    declaration !== undefined && "input" in declaration.options
      ? declaration.options.input
      : undefined;
  return typeof input === "function" ? (input as DtoClass) : undefined;
}

/** `record` with surrogates for its masked values and stubs for its files; its ids are the source's own. */
export function surrogatedRecord(record: ExecutionHistoryRecord, graph: Graph): ForkableRecord {
  const surrogates = surrogatesOf(record);
  const valueOf = <T extends ScopeValueRecord | OutdatedValueRecord>(one: T): T => ({
    ...one,
    value: surrogates.value(one.value, dtoOfValue(graph, one)),
  });
  const replaced = surrogates.value(record) as ExecutionHistoryRecord;
  const stubs = new ShadowFileStubs(record.tenantId);
  const whole: ExecutionHistoryRecord = {
    ...replaced,
    executionId: record.executionId,
    threadId: record.threadId,
    tenantId: record.tenantId,
    input: surrogates.value(record.input, dtoOfStart(graph, record.start.name)),
    scope: record.scope.map(valueOf),
    outdatedValues: record.outdatedValues.map(valueOf),
  };
  return {
    record: stubs.rehydrated(whole),
    fileTranscripts: stubs.remappedTranscripts(transcriptsOf(record)),
  };
}

const PLACEHOLDER = new RegExp(`^${PLACEHOLDER_FORM}$|${TOKEN_FORM}`, "u");

/** Whether a value holds something a mask hid and no surrogate replaced. */
export function isOpaque(value: unknown): boolean {
  if (typeof value === "string")
    return PLACEHOLDER.test(value) || value.includes(PARTLY_HIDDEN) || value.includes(MASK_FAILED);
  if (Array.isArray(value)) return value.some(isOpaque);
  if (!isWalkable(value)) return false;
  return SUMMARY in value || Object.values(value).some(isOpaque);
}

/** Whether what a mask left stands for the whole value: a file without its bytes, a summary. */
const isWhole = (kept: unknown): boolean =>
  isRedactedFile(kept) || (isWalkable(kept) && SUMMARY in kept);

/** The paths under `path` at which `forked` holds something else than the record said, or something still hidden. */
function maskedPaths(path: string, kept: unknown, forked: unknown): readonly string[] {
  if (Array.isArray(kept) && Array.isArray(forked))
    return kept.flatMap((item: unknown, at) =>
      maskedPaths(`${path}[${String(at)}]`, item, forked[at]),
    );
  if (isWhole(kept)) return [path];
  if (isWalkable(kept) && isWalkable(forked))
    return Object.entries(kept).flatMap(([field, item]) =>
      maskedPaths(`${path}.${field}`, item, forked[field]),
    );
  return isOpaque(forked) || !isDeepStrictEqual(kept, forked) ? [path] : [];
}

/** What of a rebuilt state is not the source's own value. */
export interface ForkMaskedState {
  /** The fields a mask had hidden, by path: `input.<field>`, `scope.<slot>.<field>`, `outdated.<slot>.<field>`. */
  readonly maskedFields: readonly string[];
  /** Whether one of them is still hidden: nothing could stand for it. */
  readonly hasRedactedFields: boolean;
}

type State = Pick<ForkRehydrated, "startInput" | "scope" | "outdatedValues">;

/** What the state a fork starts from, `forked`, has of masked values: `kept` is the same state as the record holds it. */
export function maskedStateOf(kept: State, forked: State): ForkMaskedState {
  const valuesOf = ({ startInput, scope, outdatedValues }: State) => [
    ["input", startInput] as const,
    ...Object.entries(scope).map(([slot, one]) => [`scope.${slot}`, one.value] as const),
    ...outdatedValues.map((one) => [`outdated.${one.slot}`, one.value] as const),
  ];
  const values = valuesOf(forked);
  return {
    maskedFields: valuesOf(kept).flatMap(([path, value], at) =>
      maskedPaths(path, value, values[at]?.[1]),
    ),
    hasRedactedFields: values.some(([, value]) => isOpaque(value)),
  };
}
