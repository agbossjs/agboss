import { PiiError } from "../core/error-families/limit-errors.js";
import { errorRecordOf } from "../core/error-record.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { bareRecordOf, ComponentKind } from "../flow/runtime/records.js";
import { reportToFrame } from "../finops/report-to-frame.js";
import type { UsageRecord } from "../finops/usage.js";
import type { GuardrailDecisionRecord } from "../flow/runtime/step-records.js";
import { GuardrailSide } from "../components/policy-decorators.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import { refusedAnswerMessage } from "../prompts/agents.js";
import {
  AnswerUnreadError,
  onAnswer,
  withheldCall,
  withheldResult,
  type EndedAnswer,
} from "../graph/agent-loop/withheld-answer.js";
import { ToolAnswerWithheldReason } from "../infrastructure/execution-audit-log.repository.js";
import type { StagedFiles } from "./staged-files.js";
import { answerMaskOf, checkedAnswer, sentToGuardrail } from "./answer-spend.js";
import type { FileMask } from "./file-mask.js";
import type { StoredToolFiles, ToolTask } from "../graph/agent-loop/state.js";
import { dtoOf } from "../dto/redact.js";
import type { AgentLoopDeps } from "../graph/agent-loop/deps.js";
import type { AnyTool, ToolOutput } from "../tools/index.js";
import { filesOfValue } from "./input-files.js";
import {
  NO_FILES,
  filePiecesOf,
  type FileBatch,
  type FileTally,
  type FilePieces,
  type SourceFile,
} from "./visit-files.js";
import { FileSource } from "./model-files.js";

/**
 * The files a tool's result holds, read for the model (#899 §2): the tool message stays text — the
 * descriptor — and a user message with the parts follows it. Read where the tool ran, once; the
 * visit's limits are checked where its calls are collected.
 */
export async function toolFilesOf(
  deps: AgentLoopDeps,
  tool: AnyTool,
  output: ToolOutput<unknown> | undefined,
  run: {
    readonly tally: FileTally;
    readonly cache: Readonly<Record<string, string>>;
    readonly mask?: FileMask | undefined;
  } & Pick<FileBatch, "beforeModelCall" | "tallySpend" | "onFailedSpend">,
): Promise<ToolFilesBuilt | undefined> {
  const runtime = deps.fileRuntime;
  if (runtime?.settings.sources.includes(FileSource.ToolResults) !== true) return undefined;
  const dto = dtoOf(tool.output);
  if (output?.kind !== "ok" || dto === undefined) return undefined;
  const found = filesOfValue(dto, output.value, tool.name);
  if (found.length === 0) return undefined;
  const files = found.map((file) => ({ ...file, producer: `tool ${tool.name}` }));
  // the files the visit holds count: its limits are checked before any read or transcription
  const built = await filePiecesOf({ ...run, runtime, files, first: run.tally.count + 1 });
  return { ...built, sources: files, isGuarded: runtime.settings.guardToolResultFiles };
}

/** What a tool call's files add to its task: its stored files, the transcriptions made, the spend. */
export interface TaskFiles {
  readonly files?: StoredToolFiles;
  readonly transcripts?: Readonly<Record<string, string>>;
  /** The tokens the masked transcriptions introduced. */
  readonly tokens?: PiiTokenMap;
  readonly usage: readonly UsageRecord[];
  /** The input guardrails' decisions on the files (#899 §8). */
  readonly decisions?: readonly GuardrailDecisionRecord[];
  /**
   * Why the call is refused: a block rule in a file's text, or an input guardrail that blocked its
   * files. The model reads `content` as the tool's result and sees no file (#899 §5, §8).
   */
  readonly refused?: { readonly content: string; readonly error: Error };
}

/** The read files, and whether the input guardrails check them (`guardToolResultFiles`). */
type ToolFilesBuilt = FilePieces & {
  readonly sources: readonly SourceFile[];
  readonly isGuarded: boolean;
};

/**
 * The call's files read before the task ends: the visit's budgets and file limits are checked before any
 * read or transcription, the transcriptions masked by the agent's policies.
 */
async function readToolFiles(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  output: ToolOutput<unknown> | undefined,
  spent: UsageRecord[],
): Promise<ToolFilesBuilt | undefined> {
  const { budget, fileTally = NO_FILES } = task;
  const set = deps.pii?.withValues(task.piiValues ?? []).withFieldKey(task.piiKey);
  const run = {
    tally: fileTally,
    cache: task.transcripts ?? {},
    mask: answerMaskOf(set, task.piiTokens ?? {}),
    beforeModelCall: () => {
      if (budget !== undefined) deps.budgets.check(budget.usage, budget.path, budget.loop);
    },
    tallySpend: (records: readonly UsageRecord[]) => deps.budgets.tally(records, budget?.path),
    onFailedSpend: (records: readonly UsageRecord[]) => spent.push(...records),
  };
  const built = await onAnswer(ToolAnswerWithheldReason.Files, () =>
    toolFilesOf(deps, tool, output, run),
  );
  if (built !== undefined) spent.push(...built.usage);
  return built;
}

/**
 * The input guardrails on the files of a tool's result (`guardToolResultFiles`): their decisions, and a
 * refusal when one blocked; the answer is withheld when a guardrail cannot decide (#1763).
 */
async function guardedToolFiles(
  deps: AgentLoopDeps,
  task: ToolTask,
  built: ToolFilesBuilt,
  spent: UsageRecord[],
): Promise<Pick<TaskFiles, "usage" | "decisions" | "refused">> {
  const guardrails = deps.guardrails ?? [];
  if (!built.isGuarded || guardrails.length === 0) return { usage: built.usage };
  const set = deps.pii?.withValues(task.piiValues ?? []).withFieldKey(task.piiKey);
  const { guardedFilesOf } = await lazyLoad(import("./guarded-files.js"));
  const known = { ...task.piiTokens, ...built.tokens };
  const seen = await guardedFilesOf(
    built.viewed,
    deps.agent.maxResultSize,
    answerMaskOf(set, known),
    (records) => spent.push(...records),
  );
  spent.push(...seen.usage);
  const checked = {
    text: "",
    component: bareRecordOf(deps.agent.name, ComponentKind.Agent),
    side: GuardrailSide.Input,
    files: seen.files,
  };
  const guarded = await checkedAnswer(guardrails, checked, deps.observer, spent);
  const usage = [...built.usage, ...seen.usage, ...guarded.usage];
  if (guarded.kind === "passed") return { usage, decisions: guarded.decisions };
  const refused = { content: refusedAnswerMessage(guarded.error.refusal), error: guarded.error };
  return { usage, decisions: guarded.decisions, refused };
}

/**
 * The files of a call's result, read before the task ends (budgets, limits, masked transcriptions), then
 * the input guardrails on them: a block rule in a file's text, heading or name and a guardrail's block refuse the call; any other
 * failure is an `AnswerUnreadError` with everything spent until then (#1763).
 * The stored call holds references and digests, never bytes — they are read again, pinned, where the
 * calls are collected.
 */
export async function taskFilesOf(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  output: ToolOutput<unknown> | undefined,
): Promise<TaskFiles> {
  const spent: UsageRecord[] = [];
  try {
    return await checkedFilesOf(deps, tool, task, output, spent);
  } catch (error) {
    if (error instanceof PiiError.Refused) {
      const refused = { content: refusedAnswerMessage(), error };
      return { usage: [...spent, ...error.usage], refused };
    }
    if (!(error instanceof AnswerUnreadError)) {
      reportToFrame(spent);
      throw error;
    }
    throw new AnswerUnreadError([...spent, ...error.usage], error.cause, error.reason);
  }
}

/** The files read, then checked; what each paid step cost is in `spent` as soon as it is known. */
async function checkedFilesOf(
  ...[deps, tool, task, output, spent]: [...Parameters<typeof taskFilesOf>, UsageRecord[]]
): Promise<TaskFiles> {
  const built = await readToolFiles(deps, tool, task, output, spent);
  if (built === undefined) return { usage: [] };
  const guarded = await guardedToolFiles(deps, task, built, spent);
  const rest = { ...guarded, transcripts: built.transcripts, tokens: built.tokens };
  return guarded.refused === undefined
    ? finishedFiles(built, task.fileTally ?? NO_FILES, rest)
    : rest;
}

/** The task's files as stored: references and digests with their counts. */
function finishedFiles(
  built: FilePieces & { readonly sources: readonly SourceFile[] },
  before: FileTally,
  rest: Omit<TaskFiles, "files">,
): TaskFiles {
  const files = {
    sources: built.sources,
    digests: built.digests,
    count: built.tally.count - before.count,
    bytes: built.tally.bytes - before.bytes,
  };
  return { ...rest, files };
}

/**
 * The guarded call with the files of its result read (#899) and what they cost counted; the files the call holds back (`staged`)
 * are read from there. A file that cannot be read, shown or checked withholds the answer (#1763).
 */
export async function withFiles<TCall extends EndedAnswer>(
  deps: AgentLoopDeps,
  tool: AnyTool,
  task: ToolTask,
  guarded: TCall,
  staged?: StagedFiles,
): Promise<TCall & Omit<TaskFiles, "refused">> {
  const { closed: given } = guarded;
  // no file of an answer that is withheld or refused is read: the model gets neither
  if (given.isWithheld === true || given.refusal !== undefined)
    return { ...guarded, closed: { ...given, usage: deps.budgets.tally(given.usage) }, usage: [] };
  const fileRuntime = staged?.runtimeOver(deps.fileRuntime) ?? deps.fileRuntime;
  try {
    // the tokens of the answer's text are the execution's too: a value in its files has the same one
    const known = { ...task, piiTokens: { ...task.piiTokens, ...given.piiTokens } };
    const taken = await taskFilesOf({ ...deps, fileRuntime }, tool, known, guarded.output);
    const { refused, ...read } = taken;
    const usage = deps.budgets.tally([...given.usage, ...read.usage]);
    // a refused call's files never reach the model: it reads the refusal as the tool's result (#899 §5, §8)
    const closed: EndedAnswer["closed"] =
      refused === undefined
        ? { ...given, usage }
        : { ...given, usage, content: refused.content, refusal: errorRecordOf(refused.error) };
    return { ...guarded, closed, ...read };
  } catch (error) {
    if (!(error instanceof AnswerUnreadError)) {
      reportToFrame(given.usage);
      throw error;
    }
    const set = deps.pii?.withFieldKey(task.piiKey);
    const usage = deps.budgets.tally([...given.usage, ...error.usage]);
    const { reason, cause } = error;
    const closed = withheldResult(set, task.callId, { usage, reason, cause });
    // the guardrail that could not decide had the file already: its record stays with the call (#1703)
    return { ...withheldCall(tool, guarded, closed), usage: [], ...sentToGuardrail(cause) };
  }
}
