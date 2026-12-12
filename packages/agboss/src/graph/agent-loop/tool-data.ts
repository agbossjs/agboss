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
