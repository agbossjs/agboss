import { createHash } from "node:crypto";
import { FileError } from "../core/error-families/remote-errors.js";
import { StepError } from "../core/error-families/step-errors.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import { bytes as byteSize } from "../units/index.js";
import { sha256Of, type FileContent } from "./file-bytes.js";
import { needsTranscriber, transcriptKeyOf, viewOf, type ViewResult } from "./file-views.js";
import type { FileView } from "./model-files.js";
import type { FileBatch, FileRuntime, SourceFile } from "./visit-files.js";

/**
 * A file of an earlier turn whose transcription is not its whole text (#899). An input's file fails
 * the step, a tool's has its answer withheld (#1763); a history file would fail, and bill, every later message of its thread. So it is shown as its
 * descriptor, `(transcription incomplete)`, and that is remembered: a mark in the file store, kept as a file of
 * the execution that tried — its file policy's `ttl`, after which the file is tried once more. The mark names the
 * file as its turn does and what transcribed it: another model, bound or transcriber tries again at once, and so
 * does the file sent again.
 */

export const TRANSCRIPTION_INCOMPLETE_CODE = "files.transcription-incomplete";

const markIdOf = (runtime: FileRuntime, content: FileContent, fromTurn: string): string =>
  `transcription-incomplete-${createHash("sha256")
    .update(`${fromTurn}|${transcriptKeyOf(runtime, content, "")}`)
    .digest("hex")
    .slice(0, 40)}`;

/** Keeps the mark; the first of two executions that tried at once stands. */
async function remember(runtime: FileRuntime, fileId: string, reason: string): Promise<void> {
  const { store, tenantId, ownerId, clock } = runtime.context();
  const bytes = Buffer.from(reason);
  const saving = store.save({
    tenantId,
    fileId,
    ownerId,
    mediaType: "text/plain",
    sha256: sha256Of(bytes),
    sizeBytes: byteSize(bytes.byteLength),
    createdAt: clock.now(),
    bytes,
  });
  await saving.catch((error: unknown) => {
    if (!(error instanceof FileError.Conflict)) throw error;
  });
}

/** One file in one view; a history file with no whole transcription is its heading, saying so. */
export async function sourceViewOf(
  batch: FileBatch,
  source: SourceFile,
  shown: { readonly content: FileContent; readonly view: FileView; readonly heading: string },
  known: PiiTokenMap,
): Promise<ViewResult> {
  const { content, view, heading } = shown;
  const { runtime } = batch;
  const { fromTurn } = source;
  if (fromTurn === undefined || !needsTranscriber(batch, content, view))
    return viewOf(batch, content, view, heading, known);
  const incomplete: ViewResult = {
    pieces: [{ kind: "text", text: `${heading} (transcription incomplete)` }],
    tokens: {},
  };
  const fileId = markIdOf(runtime, content, fromTurn);
  const { store, tenantId } = runtime.context();
  if ((await store.findMetadata({ tenantId, fileId })) !== undefined) return incomplete;
  try {
    return await viewOf(batch, content, view, heading, known);
  } catch (error) {
    if (!(error instanceof StepError.TranscriptionIncomplete)) throw error;
    await remember(runtime, fileId, error.reason);
    runtime.log?.warn(
      TRANSCRIPTION_INCOMPLETE_CODE,
      `${runtime.agent}: a file of an earlier turn has no whole transcription (${error.reason}): its model reads the descriptor only`,
    );
    return incomplete;
  }
}
