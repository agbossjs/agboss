import type { SourceFile } from "../../files/visit-files.js";

/**
 * How a stored tool call's data ended, for its model's `<tool-data>` frame (#1527): plain data in
 * the checkpoint, read by the collect node; and its files as stored (#899).
 */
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

/** How a stored call ended. */
export interface StoredCallEnd {
  /** As data (#1527): the collect node's `<tool-data>` frame; absent in an old call. */
  readonly data?: StoredToolData;
  /** The tool ran and its answer is withheld (#1763): the call counts as made. */
  readonly isAnswerWithheld?: true;
}
