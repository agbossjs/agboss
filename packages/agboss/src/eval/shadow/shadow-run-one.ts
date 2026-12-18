import type { AppDeps } from "../../app/app-deps.js";
import type { ExecutionOutput } from "../../app/types.js";
import type { BuiltApplication } from "../../application/create-app.js";
import { definedOf, type IdGenerator } from "../../infrastructure/clock.js";
import type { Class } from "../../components/injection.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import { inOwnChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { attemptChangeOf } from "../run/attempt-isolation.js";
import { FileRepository } from "../../infrastructure/file.repository.js";
import { ShadowFileStubs, ShadowTranscripts, seedStoredStubs } from "./shadow-files.js";
import { shadowCallsOf } from "./shadow-calls.js";
import { candidateRecordOf } from "./shadow-candidate.js";
import { candidateRun, type CandidateRun } from "./shadow-candidate-run.js";
import { ShadowCassette, type ShadowProjection } from "./shadow-cassette.js";
import { classifyShadow } from "./shadow-classify.js";
import { writePastTurns, type ShadowPastTurn } from "./shadow-history.js";
import type { ShadowReplay, ShadowSide } from "./shadow-kinds.js";
import { inShadowScope, SHADOW_SUITE } from "./shadow-scope.js";
import { criterionLoaderOf } from "../judge-gate/judge-world.js";
import { requireApplication } from "../../application/application.js";
import { candidateTurnOf, judgedReplay, keptTurnOf, type ShadowJudge } from "./shadow-judges.js";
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
  /** The candidate's starts by name: each one's class and the workflow it opens. */
  readonly starts: ReadonlyMap<string, { readonly component: Class; readonly workflow: string }>;
  readonly idGenerator: IdGenerator;
  /** The suites' judges by start name (`--judges`, #726): each replay of such a start is judged on both sides. */
  readonly judges?: ReadonlyMap<string, readonly ShadowJudge[]> | undefined;
}

/** One record to replay: surrogated, with its thread's earlier turns (surrogated too). */
export interface ShadowInput {
  readonly record: ExecutionHistoryRecord;
  readonly past: readonly ShadowPastTurn[];
}

/** How the candidate's run ended. */
/**
 * The candidate's side when it keeps no history: its last output and the spend it reports; a failure, what its agents'
 * model calls were heard to spend (the cap's lower bound — a candidate that keeps its history is charged all of it).
 */
const candidateSideOf = (ran: CandidateRun, cost: CandidateCost): ShadowSide =>
  ran.output === undefined
    ? failedSideOf(ran.error, cost)
    : endedSideOf(ran.output, cost.latencyMs);

/** The kept transcriptions of the record and of every child below it. */
function transcriptsOf(tree: {
  readonly fileTranscripts?: Readonly<Record<string, string>> | undefined;
  readonly children: readonly {
    readonly fileTranscripts?: Readonly<Record<string, string>> | undefined;
    readonly children: readonly unknown[];
  }[];
}): Readonly<Record<string, string>> {
  return Object.assign(
    {},
    tree.fileTranscripts,
    ...tree.children.map((child) => transcriptsOf(child as typeof tree)),
  ) as Readonly<Record<string, string>>;
}

/** What one replay holds while it runs: its leaks, its cassette, its spend, how to halt it. */
interface ReplayParts {
  readonly tripwire: ShadowTripwire;
  readonly cassette: ShadowCassette;
  readonly spend: ShadowSpend;
  readonly signal: AbortSignal;
  /** The record with its files as stubs: what the candidate is given and the cassette is made of. */
  readonly execution: ExecutionHistoryRecord;
  readonly stubs: ShadowFileStubs;
  readonly projection: ShadowProjection;
  /** The earlier turns with their files as stubs. */
  readonly past: readonly ShadowPastTurn[];
}

/** The replay on its own instance: the thread written, the start run, both sides compared. */
async function replayOn(
  built: BuiltApplication,
  run: ShadowRun,
  input: ShadowInput,
  parts: ReplayParts,
): Promise<ShadowReplay> {
  const { record } = input;
  // the selection took only records whose start the candidate has, and a start's workflow is built with it
  const start = definedOf(
    run.starts.get(record.start.name),
    // Stryker disable next-line StringLiteral: the invariant's text, never reached (the selection checked it)
    "a selected record's start is the candidate's",
  );
  const workflow = definedOf(
    built.workflows.find((one) => one.deps.config.name === start.workflow),
    // Stryker disable next-line StringLiteral: the invariant's text, never reached (a start's workflow is built with it)
    "a start's workflow is built",
  );
  const { clock } = built.infrastructure;
  // what the observability masks of the candidate's workflows show of a string: the other half of the lookup's domain
  const masks = built.workflows.map((one) => one.deps.pii?.observability);
  parts.projection.text = (text) => masks.reduce((shown, mask) => mask?.text(shown) ?? shown, text);
  // the earlier turns' files, as stored files of the turns' executions (what a history file is read from)
  await seedStoredStubs(
    workflow.deps.container.get(FileRepository),
    { tenantId: record.tenantId, now: clock.now() },
    parts.stubs.stored,
  );
  await writePastTurns(workflow.deps, record, parts.past);
  const began = clock.now().getTime();
  const ran = await candidateRun(built.app, start.component, parts.execution, parts.signal);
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
    untaken: ran.kept.untaken(),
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
    ...(await judgedOf(built, workflow.deps, run, {
      record,
      recorded,
      output: ran.output,
    })),
  };
}

/** What the judges of the record's start say of both sides, and what they cost; none asked for, or none for its start: nothing. */
async function judgedOf(
  built: BuiltApplication,
  deps: AppDeps,
  run: ShadowRun,
  sides: {
    readonly record: ExecutionHistoryRecord;
    readonly recorded: ExecutionHistoryRecord | undefined;
    /** The candidate's last output: a replay that left its world was halted there, cancelled, never finished — so never judged. */
    readonly output: ExecutionOutput | undefined;
  },
): Promise<Pick<ShadowReplay, "judges" | "judgeSpend">> {
  const { record } = sides;
  const judges = run.judges?.get(record.start.name) ?? [];
  if (judges.length === 0) return {};
  const { application } = built.assembled;
  const loader = criterionLoaderOf(built.assembled, deps.config.name, process.env)();
  // a model judge's provider: its suite's, else the application's — as `score-traces` pins it
  // Stryker disable next-line StringLiteral: equivalent: the caller's name is only in the error of a class that is no application, and a built candidate is one
  const appProvider = requireApplication(application, "shadowReplay").options.modelProvider;
  const pinned = judges.map((one) => ({ ...one, suiteProvider: one.suiteProvider ?? appProvider }));
  const candidate = await candidateTurnOf(deps, record, sides.recorded, sides.output);
  const judged = await judgedReplay({ deps, loader }, pinned, {
    kept: keptTurnOf(record),
    candidate,
  });
  return { judges: judged.verdicts, judgeSpend: { usd: judged.usd, tokens: judged.tokens } };
}

/** Replays one record on an instance of its own, inside its scope; the instance is closed however it ends. */
export function replayRecord(run: ShadowRun, input: ShadowInput): Promise<ShadowReplay> {
  const { record } = input;
  const controller = new AbortController();
  const tripwire = new ShadowTripwire(() => {
    controller.abort();
  });
  const stubs = new ShadowFileStubs(record.tenantId);
  // the earlier turns first: their files are stored under their own executions; then the record's own
  const past = input.past.map((turn) =>
    turn.ownerId === undefined
      ? turn
      : {
          ...turn,
          input: stubs.rehydratedTurn(turn.input, turn.ownerId),
          output: stubs.rehydratedTurn(turn.output, turn.ownerId),
        },
  );
  const execution = stubs.rehydrated(record);
  const projection: ShadowProjection = {
    fieldKey: `shadow-replay:${record.executionId}`,
    text: (text) => text,
  };
  const cassette = new ShadowCassette(shadowCallsOf(execution), tripwire, projection);
  const transcripts = new ShadowTranscripts(stubs.remappedTranscripts(transcriptsOf(record)));
  const parts = {
    tripwire,
    cassette,
    spend: new ShadowSpend(),
    signal: controller.signal,
    execution,
    stubs,
    past,
    projection,
  };
  return inShadowScope({ cassette, tripwire, transcripts }, () =>
    inOwnChildSignals(async () => {
      // Stryker disable next-line ObjectLiteral: the pin (business time, the run's ids) is attemptChangeOf's (#884); it reaches only pause deadlines and budget windows
      const pin = { now: new Date(record.startedAt), idGenerator: run.idGenerator };
      const change = attemptChangeOf(run.base, SHADOW_SUITE, pin);
      // a pinned `now` (no scripted time) gives the attempt no observer of its own: the replay's spend is its one
      const built = await run.base.rebuild({
        ...change,
        seams: { ...change.seams, observers: [parts.spend] },
      });
      try {
        return await replayOn(built, run, input, parts);
      } finally {
        await built.app.close();
      }
    }),
  );
}
