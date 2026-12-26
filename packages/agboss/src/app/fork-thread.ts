import { pastTurnsOf, writePastTurns } from "../eval/shadow/shadow-history.js";
import { ShadowFileStubs } from "../eval/shadow/shadow-files.js";
import { ForkError } from "../core/error-families/fork-errors.js";
import { systemClock, randomIdGenerator } from "../infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { threadMemoryOf, type ThreadMemory } from "../run/thread.js";
import { isTurn } from "../run/turns.js";
import type { AppDeps } from "./app-deps.js";
import { hiddenPaths } from "./fork-hidden.js";
import type { ResolvedForkSource } from "./fork-source.js";
import { surrogatesOf } from "./fork-surrogates.js";

/**
 * What a fork's agents remember of the source's thread (#1621): the turns that ended before the source began, read into
 * a store of the fork's own in memory — the source's thread is only read, and the fork's new thread gets no copy of them
 * (its checkpoint has what its agents were shown). A turn nothing kept is not there.
 */

/** Every kept turn is read: how deep each reader looks is its memory's to say. */
const ALL_TURNS = Number.MAX_SAFE_INTEGER;

/** The deps whose turns are a fresh store in memory. */
const withOwnTurns = (deps: AppDeps): AppDeps => ({
  ...deps,
  turns: new InMemoryExecutionRecordRepository(deps.clock ?? systemClock, randomIdGenerator),
});

/** Appends the thread's turns before the source as the turn store holds them, for a source read raw; how many. */
async function copyRawTurns(
  from: AppDeps,
  to: AppDeps,
  source: ResolvedForkSource,
): Promise<number> {
  const { tenantId, threadId, executionId } = source.record;
  const all = await from.turns.lastTurns(tenantId, threadId, ALL_TURNS);
  const at = all.findIndex((turn) => turn.runId === executionId);
  const turns = all.slice(0, Math.max(at, 0)).filter(isTurn);
  if (turns.length === 0) return 0;
  await to.turns.createThread({ workflow: from.config.name, tenantId, threadId });
  for (const turn of turns) await to.turns.append(turn);
  return turns.length;
}

/** The kept turns of the thread before the source. */
async function keptTurnsOf(
  { record, beside }: ResolvedForkSource,
  history: ExecutionHistoryRepository,
) {
  const { tenantId, threadId } = record;
  return pastTurnsOf(
    record,
    beside ?? (await history.findAllByTenantIdAndThreadId(tenantId, threadId)),
  );
}

type KeptTurns = Awaited<ReturnType<typeof keptTurnsOf>>;

/** Refuses a live fork whose agents would read a masked value in an earlier turn, and could send it on. */
function assertPlain(turns: KeptTurns): void {
  const fields = turns.flatMap(({ executionId, input, output }) => [
    ...hiddenPaths(`thread.${executionId}.input`, input),
    ...hiddenPaths(`thread.${executionId}.output`, output),
  ]);
  if (fields.length > 0) throw new ForkError.SurrogateLiveRefused({ fields });
}

/** Writes the thread's turns before the source from the records that keep them, through the source's surrogates; how many. */
async function writeKeptTurns(
  to: AppDeps,
  { record }: ResolvedForkSource,
  turns: KeptTurns,
): Promise<number> {
  const surrogates = surrogatesOf(record);
  const stubs = new ShadowFileStubs(record.tenantId);
  const past = turns.map((turn) => ({
    ownerId: turn.executionId,
    start: turn.start.name,
    input: stubs.rehydratedTurn(surrogates.value(turn.input), turn.executionId),
    finish: turn.finish.name,
    output: stubs.rehydratedTurn(surrogates.value(turn.output), turn.executionId),
  }));
  await writePastTurns(to, record, past);
  return past.length;
}

/** The memory of the source's thread, as the readers of the workflow `deps` runs see it; `undefined` for its first turn. */
export async function forkMemoryOf(
  source: ResolvedForkSource,
  history: ExecutionHistoryRepository,
  isLive: boolean,
  allowSurrogateLiveEffects = false,
): Promise<ThreadMemory | undefined> {
  const { deps } = source.workflow;
  const own = withOwnTurns(deps);
  let written: number;
  if (source.isRaw) written = await copyRawTurns(deps, own, source);
  else {
    const turns = await keptTurnsOf(source, history);
    if (isLive && !allowSurrogateLiveEffects) assertPlain(turns);
    written = await writeKeptTurns(own, source, turns);
  }
  return written === 0 ? undefined : threadMemoryOf(own, source.record);
}
