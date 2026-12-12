import type { BuiltApplication } from "../../application/create-app.js";
import type { IdGenerator } from "../../infrastructure/clock.js";
import type { Class } from "../../components/injection.js";
import { executeWithoutInputCheck } from "../../app/execute-without-input-check.js";
import { ExecutionStatus, type AnyTenantApp, type ExecutionOutput } from "../../app/types.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import { inOwnChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { attemptChangeOf } from "../run/attempt-isolation.js";
import { shadowCallsOf } from "./shadow-calls.js";
import { candidateRecordOf } from "./shadow-candidate.js";
import { ShadowCassette } from "./shadow-cassette.js";
import { classifyShadow } from "./shadow-classify.js";
import { writePastTurns, type ShadowPastTurn } from "./shadow-history.js";
import type { ShadowReplay, ShadowSide } from "./shadow-kinds.js";
import { KeptPauses } from "./shadow-pauses.js";
import { inShadowScope } from "./shadow-scope.js";
import { endedSideOf, failedSideOf, keptSideOf, type CandidateCost } from "./shadow-sides.js";
import { ShadowSpend } from "./shadow-spend.js";
import { ShadowTripwire } from "./shadow-tripwire.js";

/**
 * One kept execution replayed through the candidate (#1477): an instance of its own rebuilt from the candidate's
 * (in-memory stores, the business clock pinned at the record's `startedAt`, the ids of the whole run), its thread's
 * earlier turns written, its start's input executed under the replay's scope — every boundary answered from its
 * cassette, the network blocked — and each pause it opens answered with the kept decision of its target. The first leak
 * aborts it (the tripwire), and the replay is then diverged-boundary whatever the run did after.
 */

/** What every replay of a run shares. */
export interface ShadowRun {
  /** The candidate's instance, built with the frozen boundaries; each replay is rebuilt from it. */
  readonly base: BuiltApplication;
  /** The candidate's starts by name. */
  readonly starts: ReadonlyMap<string, Class>;
  readonly idGenerator: IdGenerator;
}

/** One record to replay: surrogated, with its thread's earlier turns (surrogated too). */
export interface ShadowInput {
  readonly record: ExecutionHistoryRecord;
  readonly past: readonly ShadowPastTurn[];
}

/** How the candidate's run ended. */
interface CandidateRun {
  readonly output?: ExecutionOutput;
  readonly error?: unknown;
  /** The target of the pause it rests at with no kept answer. */
  readonly restingAt?: string;
}

const hasKeys = (value: Readonly<Record<string, unknown>>): boolean =>
  Object.keys(value).length > 0;

/** The execution's contexts as kept: its tenant's values (its id at least) and its execution's, when it had any. */
function contextsOf(record: ExecutionHistoryRecord) {
  const { tenant, execution } = record.contexts;
  return {
    tenant: hasKeys(tenant) ? tenant : { tenantId: record.tenantId },
    ...(hasKeys(execution) ? { execution } : {}),
  };
}

/** Runs the start, then answers every pause it opens with the kept answer of its target, until none is left. */
async function candidateRun(
  app: AnyTenantApp,
  start: Class,
  record: ExecutionHistoryRecord,
  signal: AbortSignal,
): Promise<CandidateRun & { readonly kept: KeptPauses }> {
  const kept = new KeptPauses(record.pauses);
  try {
    const options = { threadId: record.threadId, ...contextsOf(record), signal };
    let output = await executeWithoutInputCheck(app, start, record.input, options);
    while (output.status === ExecutionStatus.Paused) {
      const pending = output.pending.find((one) => one.pauseId !== undefined);
      const answer = pending === undefined ? undefined : kept.take(pending.target);
      if (pending?.pauseId === undefined || answer === undefined)
        return { output, kept, ...(pending === undefined ? {} : { restingAt: pending.target }) };
      const caller = { tenantId: record.tenantId, signal };
      const { pauseId } = pending;
      output = await (answer.actor === undefined
        ? app.resume({ pauseId, decision: answer.decision }, caller)
        : app.resume({ pauseId, decision: answer.decision }, { ...caller, actor: answer.actor }));
    }
    return { output, kept };
  } catch (error) {
    return { error, kept };
  }
}

/**
 * The candidate's side when it keeps no history: its last output and the spend it reports; a failure, what its agents'
 * model calls were heard to spend (the cap's lower bound — a candidate that keeps its history is charged all of it).
 */
const candidateSideOf = (ran: CandidateRun, cost: CandidateCost): ShadowSide =>
  ran.output === undefined
    ? failedSideOf(ran.error, cost)
    : endedSideOf(ran.output, cost.latencyMs);

/** What one replay holds while it runs: its leaks, its cassette, its spend, how to halt it. */
interface ReplayParts {
  readonly tripwire: ShadowTripwire;
  readonly cassette: ShadowCassette;
  readonly spend: ShadowSpend;
  readonly signal: AbortSignal;
}

/** The replay on its own instance: the thread written, the start run, both sides compared. */
async function replayOn(
  built: BuiltApplication,
  run: ShadowRun,
  input: ShadowInput,
  parts: ReplayParts,
): Promise<ShadowReplay> {
  const { record } = input;
  const workflow = built.workflows.find((one) => one.deps.config.name === record.workflow.name);
  const start = run.starts.get(record.start.name);
  if (workflow === undefined || start === undefined)
    throw new Error(
      `eval.shadow-unknown-start: ${record.start.name} is not a start of the candidate`,
    );
  await writePastTurns(workflow.deps, record, input.past);
  const { clock } = built.infrastructure;
  const began = clock.now().getTime();
  const ran = await candidateRun(built.app, start, record, parts.signal);
  const latencyMs = clock.now().getTime() - began;
  const { spend, tripwire } = parts;
  const kept = keptSideOf(record);
  const recorded = await candidateRecordOf(built, record);
  const candidate =
    recorded === undefined
      ? candidateSideOf(ran, { usd: spend.usd, tokens: spend.tokens, latencyMs })
      : { ...keptSideOf(recorded), latencyMs };
  const verdict = classifyShadow(kept, candidate, {
    miss: tripwire.first,
    restingAt: ran.restingAt,
    untaken: ran.output?.status === ExecutionStatus.Finished ? ran.kept.untaken() : undefined,
  });
  return {
    executionId: record.executionId,
    tenantId: record.tenantId,
    workflow: record.workflow.name,
    start: record.start.name,
    ...verdict,
    kept,
    candidate,
    ...(tripwire.first === undefined ? {} : { boundary: tripwire.first }),
    served: parts.cassette.served,
  };
}

/** Replays one record on an instance of its own, inside its scope; the instance is closed however it ends. */
export function replayRecord(run: ShadowRun, input: ShadowInput): Promise<ShadowReplay> {
  const { record } = input;
  const controller = new AbortController();
  const tripwire = new ShadowTripwire(() => {
    controller.abort();
  });
  const cassette = new ShadowCassette(shadowCallsOf(record), tripwire);
  const parts = { tripwire, cassette, spend: new ShadowSpend(), signal: controller.signal };
  return inShadowScope({ cassette, tripwire }, () =>
    inOwnChildSignals(async () => {
      const change = attemptChangeOf(run.base, "shadow-replay", {
        now: new Date(record.startedAt),
        idGenerator: run.idGenerator,
      });
      const observers = [...(change.seams?.observers ?? []), parts.spend];
      const built = await run.base.rebuild({ ...change, seams: { ...change.seams, observers } });
      try {
        return await replayOn(built, run, input, parts);
      } finally {
        await built.app.close();
      }
    }),
  );
}
