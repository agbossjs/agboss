import { StepError } from "../../core/error-families/step-errors.js";
import { fileMaskOf } from "../../files/file-mask.js";
import { contentWithPieces } from "../../files/file-pieces.js";
import { ModelFileLimit } from "../../files/model-files.js";
import { NO_FILES, filePiecesOf, type FileTally, type SeenFile } from "../../files/visit-files.js";
import { keepingSpend } from "../../finops/report-to-frame.js";
import type { UsageRecord } from "../../finops/usage.js";
import { HumanMessage } from "../../langchain-adapter/messages.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import type { AgentLoopDeps, ToolCallRequest } from "./deps.js";
import { loopPoliciesOf } from "./model-pii.js";
import { loopUsage, type AgentLoopStateType, type StoredToolFiles } from "./state.js";

/** What the files of a move's results add to the conversation. */
interface FileMessages {
  readonly messages: readonly HumanMessage[];
  readonly tally: FileTally;
  /** The files as the visit numbers them, in order: the model's answer picks files by these numbers. */
  readonly seen: readonly SeenFile[];
  readonly tokens: PiiTokenMap;
  readonly piiMasked: Readonly<Record<string, string>>;
  readonly usage: readonly UsageRecord[];
}

/** The conversation's files after one more call's: over `maxFiles` or `maxTotalFileSize` → `StepError.ModelFileLimit`. */
function checkedTally(deps: AgentLoopDeps, before: FileTally, files: StoredToolFiles): FileTally {
  const tally = { count: before.count + files.count, bytes: before.bytes + files.bytes };
  const settings = deps.fileRuntime?.settings;
  const agent = deps.agent.name;
  if (settings !== undefined && tally.count > settings.maxFiles)
    throw new StepError.ModelFileLimit({
      agent,
      limit: ModelFileLimit.MaxFiles,
      actual: tally.count,
      allowed: settings.maxFiles,
    });
  if (settings !== undefined && tally.bytes > settings.maxTotalFileSize)
    throw new StepError.ModelFileLimit({
      agent,
      limit: ModelFileLimit.MaxTotalFileSize,
      actual: tally.bytes,
      allowed: settings.maxTotalFileSize,
    });
  return tally;
}

/**
 * The user messages that carry the files of the move's results, and what the conversation then holds
 * of them: over a limit → `StepError.ModelFileLimit` before the next model call. The files are numbered across
 * the whole visit, continuing after the input's (#899 §8); each call's are read again — the guarded path —
 * and pinned to the digests the tool task saw: the stored call holds references, never bytes.
 */
export async function fileMessagesOf(
  state: AgentLoopStateType,
  calls: readonly ToolCallRequest[],
  deps: AgentLoopDeps,
): Promise<FileMessages> {
  const { fileRuntime: runtime } = deps;
  let tally = state.fileTally;
  const messages: HumanMessage[] = [];
  const seen: SeenFile[] = [];
  const tokens: Record<string, string> = {};
  const piiMasked: Record<string, string> = {};
  const usage: UsageRecord[] = [];
  const mask = fileMaskOf(loopPoliciesOf(state, deps), state.piiTokens);
  await keepingSpend(
    () => usage,
    async () => {
      for (const call of calls) {
        const files = state.results[call.callId]?.files;
        if (files === undefined || runtime === undefined) continue;
        const first = tally.count + 1;
        tally = checkedTally(deps, tally, files);
        const built = await filePiecesOf({
          runtime,
          files: files.sources,
          tally: NO_FILES,
          cache: state.fileTranscripts,
          first,
          pins: files.digests,
          mask: mask === undefined ? undefined : { ...mask, known: { ...mask.known, ...tokens } },
          // the copies were made where the tools ran: a call here is one the cache lost, checked and counted too
          beforeModelCall: () => {
            deps.budgets.check(state.usage, state.flowPath, loopUsage(state));
          },
          tallySpend: (records) => deps.budgets.tally(records, state.flowPath),
        });
        usage.push(...built.usage);
        messages.push(new HumanMessage({ content: contentWithPieces("", built.pieces) }));
        Object.assign(tokens, built.tokens);
        for (const text of built.maskedTexts)
          if (mask !== undefined) piiMasked[mask.maskCacheKeyOf(text)] = text;
        seen.push(...seenOf(files));
      }
    },
  );
  return { messages, tally, seen, tokens, piiMasked, usage };
}

/** A call's files with the digests they were pinned to. */
const seenOf = (files: StoredToolFiles): SeenFile[] =>
  files.sources.flatMap((source, index) => {
    const digest = files.digests[index];
    return digest === undefined ? [] : [{ source, digest }];
  });
