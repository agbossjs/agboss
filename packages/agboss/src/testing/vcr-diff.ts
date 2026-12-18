import { isDeepStrictEqual } from "node:util";
import type { CassetteChange } from "./errors.js";
import type { Interaction } from "./vcr-file.js";
import type { RecordedRequestSummary } from "./vcr-summary.js";

/**
 * Why a replay missed (#1622): the recorded interaction of the same component and kind that is
 * closest to the request, and the fields that differ — a changed message, the tools, the model —
 * as data (`error.cassetteDiff`, what `agboss test --json` carries) and as lines of the message.
 */

/** One field of the request that is not what was recorded. */
export interface CassetteFieldDiff {
  /** Where: `model`, `tools`, `messages[1].content`. */
  readonly path: string;
  readonly recorded: unknown;
  readonly actual: unknown;
}

/** A miss (or a stale call) against the cassette: JSON-serializable. */
export interface CassetteDiff {
  readonly file: string;
  /** The script key of the call (`agent:refund-agent`). */
  readonly key: string;
  readonly kind: "chat" | "decision" | "decide" | "embed";
  /** How many interactions the cassette holds under that key. */
  readonly recordedForKey: number;
  /** The index, in the cassette's `interactions`, of the closest recording; absent when none has a summary. */
  readonly closestMatchIndex?: number;
  /** What changed in the component since it was recorded, when it is stale. */
  readonly staleChanges?: readonly CassetteChange[];
  /** The fields of the closest recording that differ from the request; empty when there is none to compare. */
  readonly differences: readonly CassetteFieldDiff[];
}

/** The most difference lines a message shows. */
export const MAX_DIFF_LINES = 12;

/** The longest value a difference line shows, in characters. */
export const MAX_DIFF_VALUE = 400;

type Fields = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The keys of both, the first's first. */
const keysOf = (recorded: Fields, actual: Fields): string[] => [
  ...new Set([...Object.keys(recorded), ...Object.keys(actual)]),
];

/** The fields of two messages (or of one against none) that differ, `messages[i]` deep. */
function messageDiffsOf(recorded: unknown, actual: unknown): CassetteFieldDiff[] {
  const out: CassetteFieldDiff[] = [];
  const left = Array.isArray(recorded) ? (recorded as unknown[]) : [];
  const right = Array.isArray(actual) ? (actual as unknown[]) : [];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const [was, is] = [left[index], right[index]];
    const path = `messages[${String(index)}]`;
    if (!isRecord(was) || !isRecord(is)) {
      if (!isDeepStrictEqual(was, is)) out.push({ path, recorded: was, actual: is });
      continue;
    }
    for (const key of keysOf(was, is)) {
      if (!isDeepStrictEqual(was[key], is[key]))
        out.push({ path: `${path}.${key}`, recorded: was[key], actual: is[key] });
    }
  }
  return out;
}

/** The fields of two summaries that differ, in the order they are declared. */
export function fieldDiffsOf(
  recorded: RecordedRequestSummary,
  actual: RecordedRequestSummary,
): CassetteFieldDiff[] {
  const was: Fields = recorded;
  const is: Fields = actual;
  return keysOf(was, is).flatMap((key): CassetteFieldDiff[] => {
    if (isDeepStrictEqual(was[key], is[key])) return [];
    return key === "messages"
      ? messageDiffsOf(was[key], is[key])
      : [{ path: key, recorded: was[key], actual: is[key] }];
  });
}

/** What a miss or a stale call is compared with. */
export interface CassetteDiffInput {
  readonly file: string;
  readonly key: string;
  readonly kind: CassetteDiff["kind"];
  /** The request as the run made it; absent: nothing to compare. */
  readonly actual: RecordedRequestSummary | undefined;
  readonly interactions: readonly Interaction[];
  readonly staleChanges?: readonly CassetteChange[] | undefined;
}

/** The closest recording of the request and how it differs: the one with the fewest differing fields, the first of a tie. */
export function cassetteDiffOf(input: CassetteDiffInput): CassetteDiff {
  const { file, key, kind, actual, interactions, staleChanges } = input;
  const base = {
    file,
    key,
    kind,
    recordedForKey: interactions.filter((interaction) => interaction.key === key).length,
    ...(staleChanges === undefined ? {} : { staleChanges }),
  };
  let best: { index: number; differences: CassetteFieldDiff[] } | undefined;
  for (const [index, interaction] of interactions.entries()) {
    const recorded = interaction.requestSummary;
    if (actual === undefined || recorded === undefined) continue;
    if (interaction.key !== key || interaction.kind !== kind) continue;
    const differences = fieldDiffsOf(recorded, actual);
    if (best === undefined || differences.length < best.differences.length)
      best = { index, differences };
  }
  return best === undefined
    ? { ...base, differences: [] }
    : { ...base, closestMatchIndex: best.index, differences: best.differences };
}

/** A value as one bounded line shows it. */
function shownOf(value: unknown): string {
  const text = value === undefined ? "undefined" : JSON.stringify(value);
  return text.length > MAX_DIFF_VALUE ? `${text.slice(0, MAX_DIFF_VALUE - 1)}…` : text;
}

/** The lines a message adds: which recording is the closest and, per field, what it was and what it is. */
export function diffLinesOf(diff: CassetteDiff): string[] {
  if (diff.closestMatchIndex === undefined) return [];
  const shown = diff.differences
    .slice(0, MAX_DIFF_LINES)
    .map(
      (field) =>
        `  ${field.path}: recorded ${shownOf(field.recorded)} → now ${shownOf(field.actual)}`,
    );
  const more = diff.differences.length - shown.length;
  return [
    `  closest recording: interactions[${String(diff.closestMatchIndex)}] of ${diff.key}`,
    ...shown,
    ...(more > 0 ? [`  … and ${String(more)} more differences`] : []),
  ];
}
