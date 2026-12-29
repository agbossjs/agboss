import { HumanMessage, SystemMessage, type AIMessage } from "../langchain-adapter/messages.js";
import { answeredUsageOf, chargedCall, type ChargedSpec } from "../finops/charged-call.js";
import type { ModelBinding } from "../llm/registry.js";
import type { ModelCompactionInUse } from "../memory/plan.js";
import { type Usd } from "../units/index.js";
import type { UsageRecord } from "../finops/usage.js";
import { DetectionMode } from "../pii/runtime-policy.js";
import type { PiiPolicySet } from "../pii/policy-set.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import type { Summary, Turn } from "../turns/index.js";
import type { Compacted, CompactionRun } from "./compaction.js";
import type { AgentExecutionDeps } from "./types.js";

/**
 * What both kinds of compaction share at run time (#120 PR 3, #382): what they read goes through the
 * application's and the workflow's PII policies (S84 i), and what they wrote is stored as one
 * summary of the thread from its first summarised record (a queue: from the first record due).
 */

/** A text through the policies, the tokens known after it and what masking it cost. */
export interface MaskedText {
  readonly text: string;
  readonly tokens: PiiTokenMap;
  readonly usage: readonly UsageRecord[];
}

/** What a compaction reads through: the application's and the workflow's policies, and the execution's sensitive values. */
export const compactionPoliciesOf = <TName extends string>(
  deps: Pick<AgentExecutionDeps<TName>, "pii">,
  run: Pick<CompactionRun, "sensitive">,
): PiiPolicySet | undefined => deps.pii?.workflowPolicies.withValues(run.sensitive);

/** One text through the application's and the workflow's PII policies, with its new tokens. */
export async function maskedTextOf<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  text: string,
  run: Pick<CompactionRun, "record" | "sensitive">,
  tokens: PiiTokenMap,
): Promise<MaskedText> {
  const policies = compactionPoliciesOf(deps, run);
  if (policies === undefined || policies.isEmpty) return { text, tokens, usage: [] };
  const { masked, usage } = await policies.mask(text, tokens, DetectionMode.WithModel);
  await run.record(usage);
  // a blocked value is shown as `<kind>`: the turn itself was already accepted by its readers
  return { text: masked.text, tokens: { ...tokens, ...masked.tokens }, usage };
}

/** What one compaction wrote, to store: the records it covers, its text and its cost. */
export interface CompactionWrite {
  readonly memory: string;
  readonly due: readonly Turn[];
  /** The summary it rewrites (a single summary, a custom one): it covers the thread from its start. */
  readonly current?: Summary | undefined;
  readonly text: string;
  readonly costUsd: Usd;
  /** The summaries readers see now, and how many they may see. */
  readonly summaries: number;
  readonly summaryQueueLength: number;
  /** Whether the memory is a queue: only a queue reports its length. */
  readonly isQueue: boolean;
}

/** Stores what one compaction wrote and says what it did; `undefined` when another run's summary covers the turns already. */
export async function storedCompaction<TName extends string>(
  deps: AgentExecutionDeps<TName>,
  run: Pick<CompactionRun, "tenantId" | "threadId" | "rootExecutionId">,
  write: CompactionWrite,
): Promise<Compacted | undefined> {
  const [first] = write.due;
  if (first === undefined) return undefined;
  // a list with a first record has a last one: it is the first when the list has one record
  const last = write.due.at(-1) ?? first;
  const { tenantId, threadId, rootExecutionId } = run;
  const stored = await deps.turns.addSummary({
    tenantId,
    threadId,
    rootExecutionId,
    workflow: deps.config.name,
    memory: write.memory,
    fromTurnId: write.current?.fromTurnId ?? first.id,
    firstNewTurnId: first.id,
    toTurnId: last.id,
    turns: (write.current?.turns ?? 0) + write.due.length,
    text: write.text,
    costUsd: write.costUsd,
  });
  // a run beside this one summarised these turns first: the thread has its summary, this one is spent and dropped
  if (stored === undefined) return undefined;
  return {
    memory: write.memory,
    fromTurn: await deps.turns.turnNumber(tenantId, threadId, first.id),
    toTurn: await deps.turns.turnNumber(tenantId, threadId, last.id),
    summaries: write.summaries,
    ...(write.isQueue ? { summaryQueueLength: write.summaryQueueLength } : {}),
  };
}

/** The caller a compaction's spend is recorded under. */
export const callerOf = (compaction: ModelCompactionInUse): string => `memory:${compaction.name}`;

/** Who a compaction's call is charged to: a record its answer does not carry is recorded at once. */
const summarySpecOf = (
  binding: ModelBinding,
  compaction: ModelCompactionInUse,
  run: Pick<CompactionRun, "record">,
): Pick<ChargedSpec, "caller" | "settings" | "sink"> => ({
  caller: callerOf(compaction),
  settings: binding.settings,
  sink: (records) => void run.record(records),
});

/**
 * One call of a compaction's model (#1399): its answer, with what it spent when it fails mid-way, and
 * what a provider that failed before a fallback answered billed, recorded at once. An answer that cannot be priced
 * fails the call, its tokens recorded (review 0.1.4 L4).
 */
export async function summaryAnswer(
  binding: ModelBinding,
  compaction: ModelCompactionInUse,
  input: string,
  run: Pick<CompactionRun, "callbacks" | "record">,
): Promise<{ readonly answer: AIMessage; readonly usage: UsageRecord }> {
  const caller = callerOf(compaction);
  const messages = [new SystemMessage(compaction.prompt), new HumanMessage(input)];
  const spec = { ...summarySpecOf(binding, compaction, run), sent: messages };
  const answer = await chargedCall(
    spec,
    (callbacks) => binding.model.invoke(messages, { callbacks, runName: caller }),
    run.callbacks,
  );
  return { answer, usage: answeredUsageOf(spec, answer) };
}
