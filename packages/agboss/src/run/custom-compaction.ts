import { usd } from "../units/index.js";
import type { CompactionInput, CompactionTurn, CompactMethod } from "../memory/memory.decorator.js";
import { isMemoryError, memoryError } from "../memory/memory-error.js";
import type { CustomCompactionInUse } from "../memory/plan.js";
import { summaryTextsOf } from "../memory/stored-summaries.js";
import type { UsageRecord } from "../finops/usage.js";
import { inTenant } from "../flow/context/tenant-scope.js";
import { KeySurrogates } from "../pii/key-surrogates.js";
import type { PiiFinding } from "../pii/masking.js";
import { namesOfDtos } from "../pii/object-keys.js";
import { mappedStringsAsync } from "../pii/strings.js";
import { revealedText, type PiiTokenMap } from "../pii/tokens.js";
import type { Turn } from "../turns/index.js";
import { compactionPoliciesOf, maskedTextOf, storedCompaction } from "./compaction-parts.js";
import type { CompactedOne, CompactionRun } from "./compaction.js";
import type { AgentExecutionDeps } from "./types.js";

/**
 * A custom compaction at run time (#382): when its turns are due — counted as a model's are — its
 * class's `compact()` (created by the container, run in the frame of the execution's start) gets
 * the summaries readers see now and the turns due, both through the application's and the
 * workflow's PII policies (S84 i), and gives the summaries readers see from now on. They are revealed
 * and stored as one record — the whole list, covering the thread from its first compacted turn — so
 * the next `compact()` reads them back as `previousSummaries`. A `compact()` that throws, or gives
 * no summary or an empty one, is `CompactionError`: the new execution fails before any of its work.
 */

/** `start <name>: <json>` / `finish <name>: <json>` (#272 S8): the component and its value. */
const LINE = /^(?:start|finish) (\S+): (.*)$/su;

/** A line's component and value; a line that is not one is its own value. */
function partsOf(line: string): { readonly name: string; readonly value: unknown } {
  const match = LINE.exec(line);
  if (match === null) return { name: "", value: line };
  const [, name = "", json = ""] = match;
  try {
    return { name, value: JSON.parse(json) as unknown };
  } catch {
    return { name, value: json };
  }
}

/** A turn of the thread as `compact()` reads it. */
function turnOf(turn: Turn): CompactionTurn {
  const start = partsOf(turn.task);
  const finish = partsOf(turn.replyWith);
  return {
    start: start.name,
    input: start.value,
    finish: finish.name,
    output: finish.value,
  };
}

/** What `compact()` reads, masked, and the tokens and spend of masking it. */
interface MaskedInput {
  readonly input: CompactionInput;
  readonly tokens: PiiTokenMap;
  readonly usage: readonly UsageRecord[];
}

/** The turns with their keys as `compact()` reads them, and the tokens and spend of the search. */
interface TurnsWithKeys {
  readonly turns: readonly CompactionTurn[];
  readonly tokens: PiiTokenMap;
  readonly usage: readonly UsageRecord[];
}

/**
 * A surrogate for each key of a turn's value a policy finds a value in, the stored turn as it was: `compact()` may hand the turns to a
 * model. A block rule refuses (`PiiError.Refused`). The names the workflow's DTOs declare are its code, and not searched.
 */
async function turnsWithKeys<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  given: readonly CompactionTurn[],
  run: CompactionRun,
): Promise<TurnsWithKeys> {
  const policies = compactionPoliciesOf(deps, run);
  if (policies === undefined || policies.isEmpty)
    return { turns: given, tokens: run.tokens, usage: [] };
  const usage: UsageRecord[] = [];
  const blocked: PiiFinding[] = [];
  const tokens: Record<string, string> = {};
  const keys = new KeySurrogates(
    policies,
    { tokens, usage, blocked, cached: {} },
    { known: run.tokens, declared: namesOfDtos(deps.graph.dtos.values()) },
  );
  const turns: CompactionTurn[] = [];
  for (const turn of given) {
    const input = await keys.shown(turn.input);
    turns.push({ ...turn, input, output: await keys.shown(turn.output) });
  }
  await run.record(usage);
  // the spend is recorded already: the error carries none
  const refused = await policies.refusalError(blocked, []);
  if (refused !== undefined) throw refused;
  return { turns, tokens: { ...run.tokens, ...tokens }, usage };
}

/** Every text of the input through the policies, one after the other (each may call a model). */
async function maskedInputOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  input: CompactionInput,
  run: CompactionRun,
): Promise<MaskedInput> {
  const keyed = await turnsWithKeys(deps, input.turnsToCompact, run);
  let { tokens } = keyed;
  const usage = [...keyed.usage];
  const mask = async (text: string): Promise<string> => {
    const masked = await maskedTextOf(deps, text, run, tokens);
    tokens = masked.tokens;
    usage.push(...masked.usage);
    return masked.text;
  };
  const previousSummaries: string[] = [];
  for (const summary of input.previousSummaries) previousSummaries.push(await mask(summary));
  const turnsToCompact: CompactionTurn[] = [];
  for (const turn of keyed.turns) {
    const value = await mappedStringsAsync(turn.input, mask);
    const output = await mappedStringsAsync(turn.output, mask);
    turnsToCompact.push({ ...turn, input: value, output });
  }
  return { input: { previousSummaries, turnsToCompact }, tokens, usage };
}

const isHandler = (value: unknown): value is { compact: CompactMethod } =>
  typeof value === "object" &&
  value !== null &&
  "compact" in value &&
  typeof value.compact === "function";

/** What `compact()` gave, checked: a non-empty list of non-empty texts. */
function checkedSummaries(name: string, given: unknown): readonly string[] {
  const isList = Array.isArray(given) && given.length > 0;
  const texts: readonly unknown[] = isList ? given : [];
  if (texts.length === 0 || texts.some((text) => typeof text !== "string" || text.trim() === "")) {
    const message = `${name}: compact() gave no summaries or an empty one — it gives the summaries readers see`;
    throw memoryError({ message, memory: name, summaryMaxTokens: undefined });
  }
  return texts.map((text) => String(text).trim());
}

/**
 * `compact()` of the class's instance in a frame (the execution's start, a unit runner's step), its
 * answer checked; a failure is `CompactionError` with its cause — at run time and in `testCompaction`.
 */
export async function compactedBy(
  handler: unknown,
  name: string,
  inFrame: <T>(work: () => Promise<T>) => Promise<T>,
  input: CompactionInput,
): Promise<readonly string[]> {
  try {
    if (!isHandler(handler)) throw new TypeError(`${name} has no compact(input)`);
    const given: unknown = await inFrame(() => Promise.resolve(handler.compact(input)));
    return checkedSummaries(name, given);
  } catch (error) {
    if (isMemoryError(error)) throw error;
    const message = `${name}: compact() failed`;
    throw memoryError({
      message,
      memory: name,
      summaryMaxTokens: undefined,
      cause: error,
    });
  }
}

/** `compact()` of the compaction's class, created by the application's container. */
const compacted = <TName extends string>(
  deps: AgentExecutionDeps<TName>,
  compaction: CustomCompactionInUse,
  run: CompactionRun,
  input: CompactionInput,
): Promise<readonly string[]> =>
  compactedBy(deps.container.get(compaction.type), compaction.name, run.inFrame, input);

/** A custom compaction of the records due: its summaries stored as one record, revealed. */
export async function compactWithHandler<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  compaction: CustomCompactionInUse,
  run: CompactionRun,
  due: readonly Turn[],
): Promise<CompactedOne> {
  const { tenantId, threadId } = run;
  const [current] = await deps.turns.latestSummaries(tenantId, threadId, compaction.name, 1);
  const input: CompactionInput = {
    previousSummaries: current === undefined ? [] : summaryTextsOf(current.text),
    turnsToCompact: due.map(turnOf),
  };
  const masked = await inTenant(tenantId, () => maskedInputOf(deps, input, run));
  const given = await compacted(deps, compaction, run, masked.input);
  const summaries = given.map((text) => revealedText(text, masked.tokens).text);
  const stored = await storedCompaction(deps, run, {
    memory: compaction.name,
    due,
    current,
    text: JSON.stringify(summaries),
    costUsd: usd(0),
    summaries: summaries.length,
    summaryQueueLength: summaries.length,
    isQueue: false,
  });
  return stored === undefined
    ? { usage: masked.usage }
    : { usage: masked.usage, compacted: stored };
}
