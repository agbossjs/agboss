import { StepError } from "../core/error-families/step-errors.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import { sha256Of, type FileContent } from "./file-bytes.js";
import {
  maskedTextPieces,
  originalPieces,
  ownTranscriptOf,
  textPiece,
  type FilePiece,
  type MadeEntry,
} from "./file-pieces.js";
import { isTextFormat } from "./file-needs.js";
import { FileView } from "./model-files.js";
import { redactedViewOf } from "./redacted-view.js";
import type { FileBatch, FileRuntime } from "./visit-files.js";

/**
 * One file in one view (#899 §2, §5, §7): the original as its pieces, a transcription — from the
 * execution's cache, a text format's own text or the transcriber's — masked by the agent's policies
 * where they apply, the masked text being what is kept.
 */

/**
 * Where a transcription is cached: per file's bytes, per transcriber, model and bound, and per set of
 * policies that masked it (#899 §7). The cache lives in one execution's state — never across tenants.
 */
export const transcriptKeyOf = (
  runtime: FileRuntime,
  content: FileContent,
  policyHash: string,
): string =>
  `${content.sha256}:${runtime.transcriberKey()}:${String(runtime.settings.transcriptionMaxTokens ?? "inherited")}:${policyHash}`;

/** What one file in one view gave; what it cost is counted by the batch as it is made (`tallySpend`). */
export interface ViewResult {
  readonly pieces: readonly FilePiece[];
  /** The file as the model saw it; none when only its descriptor is shown. */
  readonly viewed?: FileContent;
  /** What was newly made for the cache (a masked text, a redacted copy), and the key it is kept under. */
  readonly made?: MadeEntry;
  readonly tokens: PiiTokenMap;
}

/** Whether showing the file in `view` calls the transcriber: no text of its own, none made in this execution. */
export const needsTranscriber = (
  { runtime, mask, cache }: Pick<FileBatch, "runtime" | "mask" | "cache">,
  content: FileContent,
  view: FileView,
): boolean =>
  view === FileView.Transcription &&
  ownTranscriptOf(content) === undefined &&
  keptTranscriptOf({ runtime, mask, cache }, content) === undefined;

/** A transcription as a file: the masked text, `text/plain`. */
function transcriptFile(content: FileContent, text: string): FileContent {
  const bytes = Buffer.from(text); // UTF-8, the default
  return {
    mediaType: "text/plain",
    ...(content.filename === undefined ? {} : { filename: content.filename }),
    bytes,
    sha256: sha256Of(bytes),
  };
}

/** The text the execution's cache has; one kept under the key that is rotated out is masked the same way: neither transcribed nor searched again. */
function keptTranscriptOf(
  { runtime, mask, cache }: Pick<FileBatch, "runtime" | "mask" | "cache">,
  content: FileContent,
): string | undefined {
  const kept = cache[transcriptKeyOf(runtime, content, mask?.policyHash ?? "")];
  const previous = mask?.previousPolicyHash;
  if (kept !== undefined || previous === undefined) return kept;
  return cache[transcriptKeyOf(runtime, content, previous)];
}

/** The whole text the transcriber gives, its cost counted; a part of it fails (`StepError.TranscriptionIncomplete`). */
async function transcribedText(batch: FileBatch, content: FileContent): Promise<string> {
  const { runtime } = batch;
  batch.beforeModelCall();
  const { text, usage, incomplete } = await runtime.transcribe(content);
  if (usage !== undefined) batch.tallySpend([usage]);
  if (incomplete !== undefined)
    throw new StepError.TranscriptionIncomplete({ agent: runtime.agent, reason: incomplete });
  return text;
}

/**
 * One file in the transcription view: from the execution's cache, a text format's own text, or the
 * transcriber's. Where policies apply the text is masked first — a block rule refuses — and the masked
 * text is what is kept; the tokens it made go to the execution.
 */
async function transcriptionOf(
  batch: FileBatch,
  content: FileContent,
  heading: string,
  known: PiiTokenMap,
): Promise<ViewResult> {
  const { runtime, mask } = batch;
  const key = transcriptKeyOf(runtime, content, mask?.policyHash ?? "");
  const cached = keptTranscriptOf(batch, content);
  const own = ownTranscriptOf(content);
  const shown = (text: string, made: string | undefined, tokens: PiiTokenMap) => ({
    pieces:
      mask === undefined
        ? [textPiece(heading, text, runtime.maxResultSize)]
        : maskedTextPieces(heading, text, runtime.maxResultSize),
    viewed: transcriptFile(content, text),
    ...(made === undefined ? {} : { made: { entry: made, key } }),
    tokens,
  });
  if (cached !== undefined) return shown(cached, undefined, {});
  if (own !== undefined && mask === undefined) return shown(own, undefined, {});
  const raw = own ?? (await transcribedText(batch, content));
  if (mask === undefined) return shown(raw, raw, {});
  const masked = await mask.mask(raw, known);
  batch.tallySpend(masked.usage);
  return shown(masked.text, masked.text, masked.tokens);
}

/** One file in one view: its pieces and the file as the model saw it. */
export async function viewOf(
  batch: FileBatch,
  content: FileContent,
  view: FileView,
  heading: string,
  known: PiiTokenMap,
): Promise<ViewResult> {
  // a text format's own text is text to the policies in any view: masked where it is read (#899 §5)
  const isMaskedText = batch.mask !== undefined && isTextFormat(content.mediaType);
  if (view === FileView.Transcription || isMaskedText)
    return transcriptionOf(batch, content, heading, known);
  if (view === FileView.Redacted)
    return { ...(await redactedViewOf(batch, content, heading)), tokens: {} };
  const pieces = originalPieces(heading, content, batch.runtime.maxResultSize);
  return { pieces, viewed: content, tokens: {} };
}
