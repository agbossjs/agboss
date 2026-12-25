import type { ErrorRecord } from "../../core/error-record.js";
import type { RagCallBody } from "../../flow/runtime/rag-calls.js";
import type { MeshLimitBody } from "../../mesh/mesh-wire.js";
import type { SourceFile } from "../../files/visit-files.js";
import type { ToolCallStop } from "./tool-stops.js";

/**
 * How a stored tool call's data ended, for its model's `<tool-data>` frame (#1527): plain data in
 * the checkpoint, read by the collect node; and its files as stored (#899).
 */
/** A finished tool call, stored under its call id: after a resume or a restart it is never run again. */
export interface StoredToolCall extends StoredCallEnd {
  readonly callId: string;
  readonly tool: string;
  readonly content: string;
  readonly stop?: ToolCallStop;
  readonly failure?: ErrorRecord;
  readonly meshLimit?: MeshLimitBody;
  readonly files?: StoredToolFiles;
  readonly searches?: readonly RagCallBody[];
  readonly reminders?: readonly string[];
}

/** An approver's decision on one call, before it ran. */
export interface CallDecision {
  readonly approved: boolean;
  readonly by: string;
  readonly reason?: string;
  readonly overrideInput?: Record<string, unknown>;
}

/** How long the appended lists were when the flow handed the agent its work. */
export interface HandedOver {
  readonly usage: number;
  readonly approvals: number;
}

/**
 * The answer to one question call of the move (#712): the role's validated answer — the call's
 * result —, which role it answered (`maxVisits` counts them per visit) and who answered.
 */
export interface QuestionCallAnswer {
  readonly tool: string;
  /** The role's answer; absent when the call was not asked. */
  readonly answer?: unknown;
  /** Who answered; absent when the call was not asked. */
  readonly by?: string;
  /** Why the call's arguments are no valid ask: nothing was asked, the model reads it as an error. */
  readonly problem?: string;
}

/** How a call ended, as its model's `<tool-data>` frame says (#1527). */
export enum ToolDataStatus {
  Ok = "ok",
  Error = "error",
  Refused = "refused",
}

/** Who gave a call's data and how it ended (#1527): `tool:<name>`, `mcp:<name>` or `a2a:<name>`. */
export interface StoredToolData {
  readonly origin: string;
  readonly status: ToolDataStatus;
}

/**
 * A tool result's files as the loop stores them (#899): references and digests, never bytes — what the
 * checkpoint and every record hold. The collect node reads them again, pinned to the digests.
 */
export interface StoredToolFiles {
  readonly sources: readonly SourceFile[];
  readonly digests: readonly string[];
  readonly count: number;
  readonly bytes: number;
}

/** How a call of the visit ended, as a declared `loopPolicy` counts it (#1525). */
export type SpinOutcome = "ok" | "refused" | "error" | "invalid";

/**
 * One call of the visit as a declared `loopPolicy` keeps it (#1525): its tool, the digest of the
 * arguments it was prepared on — after the `before` hooks, key order ignored, never the values —
 * and how it ended.
 */
export interface SpinEntry {
  readonly tool: string;
  readonly argsDigest: string;
  readonly outcome: SpinOutcome;
}

/**
 * What a call the loop answered for a spin carries (#1525): it reached its agent's
 * `loopPolicy.identicalCalls.remindAt` — refused for its frame, its trusted reminders rendered once at collect.
 */
export interface SpinReply {
  readonly spin?: true;
  readonly guides?: readonly string[];
}

/** Why a call may not be made again with the same arguments in this execution (#1843). */
export type UnsettledCallReason = "unknown-outcome" | "withheld";

/** A tool call whose repeat with the same normalized arguments is refused (#1843). */
export interface UnsettledCallEntry {
  readonly tool: string;
  readonly argsDigest: string;
  readonly why: UnsettledCallReason;
  /** The outbound call id, when known: lets the guard release once settled as not executed. */
  readonly callId?: string;
  /** All outbound call ids when a single tool invocation left more than one unknown call (#1843). */
  readonly callIds?: readonly string[];
}

/** A typed repeat-guard refusal attached to a replied call (#1843). */
export interface RepeatGuardRefusal {
  readonly code: "tool.repeat-unknown-outcome" | "tool.repeat-withheld";
  readonly why: UnsettledCallReason;
  readonly callId?: string;
}

const unsettledKeyOf = (entry: UnsettledCallEntry): string =>
  `${entry.tool}\u0000${entry.argsDigest}\u0000${entry.why}\u0000${entry.callId ?? ""}\u0000${(entry.callIds ?? []).join(",")}`;

/** Appends unsettled call entries without duplicating identical entries (#1843). */
export function appendUnsettled(
  left: readonly UnsettledCallEntry[],
  right: readonly UnsettledCallEntry[],
): UnsettledCallEntry[] {
  if (right.length === 0) return [...left];
  const seen = new Set(left.map(unsettledKeyOf));
  const merged = [...left];
  for (const entry of right) {
    const key = unsettledKeyOf(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/** How a stored call ended. */
export interface StoredCallEnd {
  /** As data (#1527): the collect node's `<tool-data>` frame; absent in an old call. */
  readonly data?: StoredToolData;
  /** The tool ran and its answer is withheld (#1763): the call counts as made. */
  readonly isAnswerWithheld?: true;
  /** The call left an outbound call of unknown outcome (#1843): repeats with the same arguments are refused. */
  readonly unknownCall?: { readonly callId?: string; readonly callIds?: readonly string[] };
}
