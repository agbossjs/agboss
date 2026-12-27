import { StepError } from "../../core/error-families/step-errors.js";
import { PiiError } from "../../core/error-families/limit-errors.js";
import { currentFrame } from "../../flow/context/frame.js";
import { keepingSpend } from "../../finops/report-to-frame.js";
import type { UsageRecord } from "../../finops/usage.js";
import { contentWithPieces } from "../../files/file-pieces.js";
import { ModelFileLimit } from "../../files/model-files.js";
import { fileMaskOf } from "../../files/file-mask.js";
import {
  NO_FILES,
  filePiecesOf,
  type FileBatch,
  type FilePieces,
  type FileRuntime,
  type FileTally,
  type SeenFile,
} from "../../files/visit-files.js";
import { ToolAnswerWithheldReason } from "../../infrastructure/execution-audit-log.repository.js";
import { HumanMessage } from "../../langchain-adapter/messages.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import { filesNotShownMessage } from "../../prompts/agents.js";
import type { AgentLoopDeps, ToolCallRequest } from "./deps.js";
import { loopPoliciesOf } from "./model-pii.js";
import { loopUsage, type AgentLoopStateType, type StoredToolFiles } from "./state.js";
import { AnswerUnreadError, nameOf, onAnswer } from "./withheld-answer.js";

/**
 * The files of a move's results, shown to the model where its calls are collected (#899). The tools have run and their answers are
 * in the conversation: a call's files that cannot be shown — gone from the store, over the visit's limits — are left out, the
 * model reads that, and the step goes on (#1763).
 */

/** What the files of a move's results add to the conversation. */
export interface FileMessages {
  readonly messages: readonly HumanMessage[];
  readonly tally: FileTally;
  /** The files as the visit numbers them, in order: the model's answer picks files by these numbers. */
  readonly seen: readonly SeenFile[];
  readonly tokens: PiiTokenMap;
  readonly piiMasked: Readonly<Record<string, string>>;
  /** What reading them again spent, those that could not be shown too: counted already. */
  readonly usage: readonly UsageRecord[];
}

/** The conversation's files after one more call's; over `maxFiles` or `maxTotalFileSize` → `StepError.ModelFileLimit`. */
function checkedTally(deps: AgentLoopDeps, before: FileTally, files: StoredToolFiles): FileTally {
  const tally = { count: before.count + files.count, bytes: before.bytes + files.bytes };
  // Stryker disable next-line OptionalChaining: fileMessagesOf skips when deps.fileRuntime is undefined before calling addFiles
  const settings = deps.fileRuntime?.settings;
  const agent = deps.agent.name;
  if (settings !== undefined && tally.count > settings.maxFiles)
    // Stryker disable next-line ObjectLiteral: checkedTally is private and reportNotShown only reads error.name
    throw new StepError.ModelFileLimit({
      agent,
      limit: ModelFileLimit.MaxFiles,
      actual: tally.count,
      allowed: settings.maxFiles,
    });
  if (settings !== undefined && tally.bytes > settings.maxTotalFileSize)
    // Stryker disable next-line ObjectLiteral: checkedTally is private and reportNotShown only reads error.name
    throw new StepError.ModelFileLimit({
      agent,
      limit: ModelFileLimit.MaxTotalFileSize,
      actual: tally.bytes,
      allowed: settings.maxTotalFileSize,
    });
  return tally;
}

/** The files of one call read again — the guarded path — and pinned to the digests the tool task saw. */
const shownFilesOf = (
  deps: AgentLoopDeps,
  runtime: FileRuntime,
  state: AgentLoopStateType,
  files: StoredToolFiles,
  given: Pick<FileBatch, "first" | "mask" | "onFailedSpend">,
): Promise<FilePieces> =>
  filePiecesOf({
    runtime,
    files: files.sources,
    tally: NO_FILES,
    cache: state.fileTranscripts,
    pins: files.digests,
    // the copies were made where the tools ran: a call here is one the cache lost, checked and counted too
    beforeModelCall: () => {
      deps.budgets.check(state.usage, state.flowPath, loopUsage(state));
    },
    tallySpend: (records) => deps.budgets.tally(records, state.flowPath),
    ...given,
  });

/** Tells the log that a call's files are not shown: the tool and the error's name, never its text. */
function reportNotShown(deps: AgentLoopDeps, tool: string, cause: unknown): void {
  const execution = currentFrame()?.execution;
  deps.log?.error(
    "tool.files-not-shown",
    `the files of the result of the tool "${tool}" are not shown to its model: ${nameOf(cause)}`,
    {
      executionId: execution?.executionId,
      tenantId: execution?.tenant.tenantId,
      attributes: { tool, error: nameOf(cause) },
    },
  );
}

/** What the files of the calls read so far add up to. */
interface Collected {
  tally: FileTally;
  readonly messages: HumanMessage[];
  readonly seen: SeenFile[];
  readonly tokens: Record<string, string>;
  readonly piiMasked: Record<string, string>;
  readonly usage: UsageRecord[];
}

/** One call's files added to `into`, all of them or none. */
async function addFiles(
  deps: AgentLoopDeps,
  runtime: FileRuntime,
  state: AgentLoopStateType,
  files: StoredToolFiles,
  into: Collected,
): Promise<void> {
  const own = fileMaskOf(loopPoliciesOf(state, deps), state.piiTokens);
  const mask = own === undefined ? undefined : { ...own, known: { ...own.known, ...into.tokens } };
  const tally = checkedTally(deps, into.tally, files);
  const built = await shownFilesOf(deps, runtime, state, files, {
    ...{ first: into.tally.count + 1, mask },
    onFailedSpend: (records) => into.usage.push(...records),
  });
  into.usage.push(...built.usage);
  into.tally = tally;
  into.messages.push(new HumanMessage({ content: contentWithPieces("", built.pieces) }));
  Object.assign(into.tokens, built.tokens);
  for (const text of built.maskedTexts)
    if (mask !== undefined) into.piiMasked[mask.maskCacheKeyOf(text)] = text;
  into.seen.push(...seenOf(files));
}

/** The message that a call's files are not shown, what was paid until then, and the log's entry. */
function sayNotShown(
  deps: AgentLoopDeps,
  state: AgentLoopStateType,
  call: ToolCallRequest,
  error: AnswerUnreadError | PiiError.Refused,
  into: Collected,
): void {
  if (error.usage.length > 0) into.usage.push(...deps.budgets.tally(error.usage, state.flowPath));
  const text = filesNotShownMessage(call.tool, call.callId);
  into.messages.push(new HumanMessage(text));
  const mask = fileMaskOf(loopPoliciesOf(state, deps), state.piiTokens);
  if (mask !== undefined) into.piiMasked[mask.maskCacheKeyOf(text)] = text;
  reportNotShown(deps, call.tool, error instanceof AnswerUnreadError ? error.cause : error);
}

/**
 * The user messages that carry the files of the move's results, and what the conversation then holds
 * of them. The files are numbered across the whole visit, continuing after the input's (#899 §8): the stored call holds
 * references, never bytes. Files that cannot be shown are a message that says so, and count for nothing.
 */
export async function fileMessagesOf(
  state: AgentLoopStateType,
  calls: readonly ToolCallRequest[],
  deps: AgentLoopDeps,
): Promise<FileMessages> {
  const into: Collected = {
    ...{ tally: state.fileTally, messages: [], seen: [], tokens: {}, piiMasked: {}, usage: [] },
  };
  const add = async (): Promise<void> => {
    for (const call of calls) {
      const files = state.results[call.callId]?.files;
      const runtime = deps.fileRuntime;
      if (files === undefined || runtime === undefined) continue;
      try {
        await onAnswer(ToolAnswerWithheldReason.Files, () =>
          addFiles(deps, runtime, state, files, into),
        );
      } catch (error) {
        if (!(error instanceof AnswerUnreadError || error instanceof PiiError.Refused)) throw error;
        sayNotShown(deps, state, call, error, into);
      }
    }
  };
  await keepingSpend(() => into.usage, add);
  return into;
}

/** A call's files with the digests they were pinned to. */
const seenOf = (files: StoredToolFiles): SeenFile[] =>
  files.sources.flatMap((source, index) => {
    const digest = files.digests[index];
    return digest === undefined ? [] : [{ source, digest }];
  });
