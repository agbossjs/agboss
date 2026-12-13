import type { Class } from "../../components/injection.js";
import type { BuildApplicationOptions, BuiltApplication } from "../../application/create-app.js";
import { startsOfApplication } from "../../application/application-starts.js";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history-types.js";
import { createSurrogates, surrogateSaltOf } from "../../pii/surrogate/index.js";
import { SequentialIdGenerator } from "../../testing/id-generator.js";
import { builtForEvalOf } from "../run/attempt-isolation.js";
import type { SpendMeter } from "../run/spend-meter.js";
import { freezeBoundaries, frozenMcpConnect } from "./shadow-boundaries.js";
import { ShadowBoundaryError } from "./shadow-boundary-error.js";
import { ShadowCassette } from "./shadow-cassette.js";
import { pastTurnsOf, type ShadowPastTurn } from "./shadow-history.js";
import type { ShadowJudge } from "./shadow-judges.js";
import type { ShadowReplay, ShadowSkipped } from "./shadow-kinds.js";
import { withShadowNetworkBlock } from "./shadow-network.js";
import { replayRecord, type ShadowInput, type ShadowRun } from "./shadow-run-one.js";
import { inShadowScope, SHADOW_SUITE, type ShadowScope } from "./shadow-scope.js";
import { selectRecords } from "./shadow-select.js";
import { ShadowTripwire } from "./shadow-tripwire.js";

/**
 * `agboss eval shadow-replay` (#1477): kept production executions replayed through a candidate build — zero requests but
 * a `@ModelProvider`'s, zero writes to a production store. The candidate is built as `eval run` builds it (its stores in
 * memory) with every boundary frozen, inside the network block; each selected record is surrogated (#885: the project's
 * salt, never the production key), replayed on an instance of its own, and charged to the shared `SpendMeter` — once a
 * limit is reached no replay starts (one in flight finishes).
 */

/** What a shadow replay is given. */
export interface ShadowReplayOptions {
  readonly application: Class;
  /** How the candidate is built: its profile, the process environment. */
  readonly build: BuildApplicationOptions;
  /** The kept executions read (an export or the live history), any order. */
  readonly records: readonly ExecutionHistoryRecord[];
  readonly limit: number;
  /** The share of the records taken, from 0 to 1. */
  readonly sample: number;
  readonly concurrency: number;
  readonly meter: SpendMeter;
  /** The project's committed salt (`eval/surrogate.salt`), when it has one. */
  readonly saltOverride?: string | undefined;
  /** The suites' judges by start name (`--judges`, #726): both sides of each replay of such a start are judged. */
  readonly judges?: ReadonlyMap<string, readonly ShadowJudge[]>;
}

/** What a shadow replay did. */
export interface ShadowReplayRun {
  /** One per replayed record, in the order the records started. */
  readonly replays: readonly ShadowReplay[];
  readonly skipped: ShadowSkipped;
  /** How many records were selected. */
  readonly selected: number;
  /** How many selected records the cap kept from replaying. */
  readonly notReplayed: number;
}

/** A record and its thread's earlier turns through the record's surrogates. */
function surrogatedInput(
  record: ExecutionHistoryRecord,
  all: readonly ExecutionHistoryRecord[],
  saltOverride: string | undefined,
): ShadowInput {
  const salt = surrogateSaltOf(record.application.name, saltOverride);
  const surrogates = createSurrogates({
    salt,
    tenantId: record.tenantId,
    traceId: record.executionId,
  });
  const past: ShadowPastTurn[] = pastTurnsOf(record, all).map((turn) => ({
    start: turn.start.name,
    input: surrogates.value(turn.input),
    finish: turn.finish.name,
    output: surrogates.value(turn.output),
  }));
  return { record: surrogates.value(record) as ExecutionHistoryRecord, past };
}

/** The candidate's instance and the scope it lives in: a boundary or a request at its build or close is refused. */
interface Candidate {
  readonly built: BuiltApplication;
  readonly close: () => Promise<void>;
}

async function candidateOf(options: ShadowReplayOptions): Promise<Candidate> {
  const tripwire = new ShadowTripwire();
  // Stryker disable next-line ArrayDeclaration: a build has no kept call; any entry would match no real call's key
  const scope: ShadowScope = { cassette: new ShadowCassette([], tripwire), tripwire };
  const build: BuildApplicationOptions = {
    ...options.build,
    container: { ...options.build.container, onCreate: freezeBoundaries },
    connectMcp: frozenMcpConnect,
  };
  const built = await inShadowScope(scope, () =>
    builtForEvalOf(options.application, build, SHADOW_SUITE),
  ).catch((error: unknown) => {
    // a start hook that called out failed the build: the leak, not the hook's failure, is what it ended with
    const leak = tripwire.first;
    throw leak === undefined ? error : new ShadowBoundaryError({ miss: leak });
  });
  const close = (): Promise<void> => inShadowScope(scope, () => built.app.close());
  const leak = tripwire.first;
  if (leak === undefined) return { built, close };
  // one that called out and carried on: the instance is closed, and nothing is replayed
  await close();
  throw new ShadowBoundaryError({ miss: leak });
}

/** Replays the selected records on `concurrency` workers, while the meter has room. */
async function replayAll(
  run: ShadowRun,
  inputs: readonly (() => ShadowInput)[],
  options: ShadowReplayOptions,
): Promise<readonly ShadowReplay[]> {
  const done: { index: number; replay: ShadowReplay }[] = [];
  // one queue for every worker; a replay that cannot run (not one that diverges) ends the run: no worker takes another
  const queue = inputs.entries();
  let isBroken = false;
  const worker = async (): Promise<void> => {
    for (const [index, input] of queue) {
      if (isBroken || options.meter.isExceeded()) return;
      const replay = await replayRecord(run, input()).catch((error: unknown) => {
        isBroken = true;
        throw error;
      });
      options.meter.charge(replay.candidate);
      if (replay.judgeSpend !== undefined) options.meter.charge(replay.judgeSpend);
      done.push({ index, replay });
    }
  };
  const workers = Math.max(1, Math.min(options.concurrency, inputs.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return done.sort((left, right) => left.index - right.index).map((one) => one.replay);
}

export function shadowReplay(options: ShadowReplayOptions): Promise<ShadowReplayRun> {
  return withShadowNetworkBlock(async () => {
    const starts = new Map(
      startsOfApplication(options.application).map(
        (one) => [one.name, { component: one.component, workflow: one.workflow }] as const,
      ),
    );
    const { selected, skipped } = selectRecords(options.records, {
      starts: new Set(starts.keys()),
      limit: options.limit,
      sample: options.sample,
    });
    const candidate = await candidateOf(options);
    try {
      const run: ShadowRun = {
        base: candidate.built,
        starts,
        idGenerator: new SequentialIdGenerator(),
        ...(options.judges === undefined ? {} : { judges: options.judges }),
      };
      const inputs = selected.map(
        (record) => () => surrogatedInput(record, options.records, options.saltOverride),
      );
      const replays = await replayAll(run, inputs, options);
      return {
        replays,
        skipped,
        selected: selected.length,
        notReplayed: selected.length - replays.length,
      };
    } finally {
      await candidate.close();
    }
  });
}
