import { StepError } from "../core/error-families/step-errors.js";
import type { FileDto } from "../dto/standard/file.js";
import { reportToFrame } from "../finops/charged-call.js";
import type { UsageRecord } from "../finops/usage.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { Bytes } from "../units/index.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import { fileContentOf, type FileContent, type FileReadContext } from "./file-bytes.js";
import { fileUnavailable, FileUnavailableReason } from "./file-errors.js";
import { checkedDeclared } from "./batch-limits.js";
import type { FileMask } from "./file-mask.js";
import { headingOf, sizeOfPiece, type FilePiece, type FilePlace } from "./file-pieces.js";
import { sourceViewOf } from "./incomplete-transcripts.js";
import type { ResolvedModelFiles } from "./file-settings.js";
import type { RedactedCopy, RedactionPlan, RedactionSite } from "./file-redactor.js";
import type { TranscriptionResult } from "./file-transcriber.js";
import { FileView, ModelFileLimit } from "./model-files.js";

/**
 * What a visit's files become in a model message (#899 §2, §3): each source file read once — through
 * the guarded path, its limits checked before any model call — and shown in the agent's views, each under
 * its own heading, the views of one file adjacent.
 */

/** A file of a source, with where it is shown from: JSON, it rides the loop's state. */
export interface SourceFile {
  readonly descriptor: FileDto;
  /** The field it sits in (an input field's name, a tool's name). */
  readonly field: string;
  /** Who gave it: the producer of the input value, or `tool <name>`. */
  readonly producer: string;
  /** A history file that retention removed (#899 §3): shown as its descriptor, `(removed)`. */
  readonly isRemoved?: boolean;
  /** A history file: the id (or url) its turn names it by; its copy here has another. */
  readonly fromTurn?: string;
}

/** A source file the model has seen in its visit, with the digest of the bytes it saw: later reads are pinned to it. */
export interface SeenFile {
  readonly source: SourceFile;
  readonly digest: string;
}

/** What the loop reads files with: its settings and where its bytes and transcriptions come from. */
export interface FileRuntime {
  readonly agent: string;
  readonly settings: ResolvedModelFiles;
  readonly maxResultSize: Bytes;
  readonly context: () => FileReadContext;
  /** The transcription of a file; the call's spend is the result's `usage`. */
  readonly transcribe: (file: FileContent) => Promise<TranscriptionResult>;
  /** Names the transcriber and its model: part of a transcription's cache key. */
  readonly transcriberKey: () => string;
  /** Whether the application's redactor makes a redacted copy of this media type (#899 §5). */
  readonly supportsRedaction: (mediaType: string) => boolean;
  /** The redacted copy of a file; what its calls spend goes to `site` as each returns, never with the result. */
  readonly redact: (
    file: FileContent,
    plan: RedactionPlan,
    site: RedactionSite,
  ) => Promise<RedactedCopy>;
  /** The root executions of the thread the execution runs in (#899 §3): the owners a history file may have. */
  readonly threadOwners: () => Promise<readonly string[]>;
  /** The application's log: a file whose transcription is not whole is a line in it. */
  readonly log?: FrameworkLog;
  /** Names the redactor and its model: part of a redacted copy's cache key. */
  readonly redactorKey: () => string;
}

/** What the loop has of its files so far: how many source files, how many bytes in all views. */
export interface FileTally {
  readonly count: number;
  readonly bytes: number;
}

export const NO_FILES: FileTally = { count: 0, bytes: 0 };

/**
 * One file in one view as a model saw it (#899 §8): what guardrails and judges are given. A
 * transcription is a `text/plain` file of the masked text; an original is the file itself.
 */
export interface ViewedFile {
  readonly content: FileContent;
  /** The heading it had in the message: field, producer, number, view. */
  readonly heading: string;
  /** The redactor's copy (a mask was there to hide kinds): its parts are never counted as unmasked (#1703). */
  readonly isRedacted?: true;
}

/** What building the pieces of some files gave. */
export interface FilePieces {
  readonly pieces: readonly FilePiece[];
  /** Every file in every view the pieces show, in the same order. */
  readonly viewed: readonly ViewedFile[];
  /** The tokens the masked transcriptions introduced (merged into the execution's `piiTokens`). */
  readonly tokens: PiiTokenMap;
  /** The texts of the pieces already masked: the model boundary skips them. */
  readonly maskedTexts: readonly string[];
  /** What the batch spent, as `FileBatch.tallySpend` gave it back: for the caller's update, counted already. */
  readonly usage: readonly UsageRecord[];
  /** The sha256 of each source file's bytes, in order: what a later read of the same files is pinned to. */
  readonly digests: readonly string[];
  /** The transcriptions made, by cache key. */
  readonly transcripts: Readonly<Record<string, string>>;
  readonly tally: FileTally;
}

/** What a batch of files is built with. */
export interface FileBatch {
  readonly runtime: FileRuntime;
  readonly files: readonly SourceFile[];
  /** What the conversation already holds. */
  readonly tally: FileTally;
  /** Transcriptions already made in this execution. */
  readonly cache: Readonly<Record<string, string>>;
  /** The number of the batch's first file in its visit; `of`: how many files the visit has, when known. */
  readonly first: number;
  readonly of?: number;
  /**
   * How the policies mask a transcription (#899 §5, §7); none where nothing is masked. The masked
   * transcription is what is cached: its key names the policies.
   */
  readonly mask?: FileMask | undefined;
  /** The digests the files must have (a later read of files already pinned): another is `digest-mismatch`. */
  readonly pins?: readonly (string | undefined)[];
  /** Called before each model call a transcription or a redaction makes: the budgets are checked. */
  readonly beforeModelCall: () => void;
  /**
   * Counts spend the moment it is made (`BudgetCheck.tally`), so the next check and a crash after it see it
   * (#899); the records it gives back are the ones the caller's update keeps.
   */
  readonly tallySpend: (records: readonly UsageRecord[]) => readonly UsageRecord[];
  /**
   * Takes what a batch that failed had spent, its earlier files' calls included: no result carries it. The
   * step's frame by default; a caller that survives the failure (a refused tool call) keeps it itself.
   */
  readonly onFailedSpend?: (records: readonly UsageRecord[]) => void;
}

/** What building the pieces of a batch has gathered so far. */
interface Gathered {
  readonly pieces: FilePiece[];
  readonly viewed: ViewedFile[];
  readonly transcripts: Record<string, string>;
  readonly tokens: Record<string, string>;
  readonly digests: string[];
  bytes: number;
}

/** A file's bytes through the guarded path, held to the digest it was pinned to (if it was). */
async function pinnedContentOf(batch: FileBatch, source: SourceFile, index: number) {
  const content = await fileContentOf(source.descriptor, batch.runtime.context());
  const pin = batch.pins?.[index];
  if (pin !== undefined && pin !== content.sha256)
    throw fileUnavailable({ reason: FileUnavailableReason.DigestMismatch });
  return content;
}

/** One file in every view of the agent's: gathered, its bytes counted against the total limit. */
async function gatherViews(
  batch: FileBatch,
  source: SourceFile,
  content: FileContent,
  place: FilePlace,
  gathered: Gathered,
): Promise<void> {
  const { runtime } = batch;
  const { settings, agent } = runtime;
  for (const view of settings.views) {
    const heading = headingOf(place, content, view);
    const known = { ...batch.mask?.known, ...gathered.tokens };
    // what an earlier file of this batch made is read as the execution's cache is: the same file is paid for once
    const cache = { ...batch.cache, ...gathered.transcripts };
    const shown = await sourceViewOf(
      { ...batch, cache },
      source,
      { content, view, heading },
      known,
    );
    gathered.bytes += shown.pieces.reduce((sum, piece) => sum + sizeOfPiece(piece), 0);
    if (gathered.bytes > settings.maxTotalFileSize)
      throw new StepError.ModelFileLimit({
        agent,
        limit: ModelFileLimit.MaxTotalFileSize,
        actual: gathered.bytes,
        allowed: settings.maxTotalFileSize,
      });
    gathered.pieces.push(...shown.pieces);
    const isRedacted = view === FileView.Redacted && batch.mask !== undefined;
    if (shown.viewed !== undefined)
      gathered.viewed.push({
        content: shown.viewed,
        heading,
        ...(isRedacted ? { isRedacted: true as const } : {}),
      });
    Object.assign(gathered.tokens, shown.tokens);
    if (shown.made !== undefined) gathered.transcripts[shown.made.key] = shown.made.entry;
  }
}

/** A history file that is no longer kept: its descriptor under its heading, `(removed)`. */
function removedPiece(batch: FileBatch, source: SourceFile, index: number): FilePiece {
  const { descriptor } = source;
  const named = descriptor.filename ?? descriptor.fileId ?? descriptor.url ?? "file";
  const where =
    batch.of === undefined
      ? String(batch.first + index)
      : `${String(batch.first + index)} of ${String(batch.of)}`;
  return {
    kind: "text",
    text: `### ${source.field} (from ${source.producer}, file ${where}: ${named}, ${descriptor.mediaType}) (removed)`,
  };
}

/**
 * The pieces of a batch of files, in order; over a limit → `StepError.ModelFileLimit`, before any model call.
 * Each call's spend is counted as it is made and leaves once: with the pieces, or with the failure (#899).
 */
export async function filePiecesOf(given: FileBatch): Promise<FilePieces> {
  checkedDeclared(given);
  const usage: UsageRecord[] = [];
  const tallySpend = (records: readonly UsageRecord[]): readonly UsageRecord[] => {
    const kept = given.tallySpend(records);
    usage.push(...kept);
    return kept;
  };
  try {
    return { ...(await gatheredPiecesOf({ ...given, tallySpend })), usage };
  } catch (error) {
    (given.onFailedSpend ?? reportToFrame)(usage);
    throw error;
  }
}

/** The batch's files read and shown one after another. */
async function gatheredPiecesOf(batch: FileBatch): Promise<Omit<FilePieces, "usage">> {
  const gathered: Gathered = {
    pieces: [],
    viewed: [],
    transcripts: {},
    tokens: {},
    digests: [],
    bytes: batch.tally.bytes,
  };
  for (const [index, source] of batch.files.entries()) {
    if (source.isRemoved === true) {
      gathered.digests.push("");
      gathered.pieces.push(removedPiece(batch, source, index));
      continue;
    }
    const content = await pinnedContentOf(batch, source, index);
    gathered.digests.push(content.sha256);
    const place = {
      field: source.field,
      producer: source.producer,
      number: batch.first + index,
      of: batch.of,
    };
    await gatherViews(batch, source, content, place, gathered);
  }
  const { pieces, bytes, ...rest } = gathered;
  return {
    ...rest,
    pieces,
    maskedTexts: pieces.flatMap((piece) => {
      switch (piece.kind) {
        case "text":
          return piece.isMasked === true ? [piece.text] : [];
        default:
          return [];
      }
    }),
    tally: { count: batch.tally.count + batch.files.length, bytes },
  };
}
