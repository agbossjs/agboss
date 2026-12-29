import type { EvalAttempt } from "../suite/attempts.js";
import { inOwnChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { attemptChangeOf } from "./attempt-isolation.js";
import { attemptTimeOf, type AttemptTime } from "./attempt-time.js";
import { turnsOfCase, type EvalCase } from "../suite/cases.js";
import { isPassTime } from "../suite/pause-steps.js";
import type { SuiteRunParts } from "./case-run.js";
import type { EvalRunError } from "./report.js";

/**
 * One attempt's identity and its own instance (#884): the case's run `run`, or one of its variants,
 * on the worker that runs it. The attempt id is the same on every run of the suite — a hook names the
 * schema or the container it resets by it.
 */

/** The only worker today: the suite runs its attempts one after the other. */
export const FIRST_WORKER = "worker-1";

/** Who an attempt is, for the hooks around it. */
export function attemptOf(
  suite: string,
  found: {
    readonly case: string;
    readonly run: number;
    readonly variant?: number;
    /** The case's `given.seed`, for the hooks that fill the sandbox (#884). */
    readonly seed?: Readonly<Record<string, unknown>> | undefined;
  },
  workerId: string = FIRST_WORKER,
): EvalAttempt {
  const tail = found.variant === undefined ? "" : `/v${String(found.variant)}`;
  return {
    case: found.case,
    run: found.run,
    ...(found.variant === undefined ? {} : { variant: found.variant }),
    workerId,
    attemptId: `${suite}/${found.case}/${String(found.run)}${tail}`,
    ...(found.seed === undefined ? {} : { seed: found.seed }),
  };
}

/** The instant a case's `given.now` names; `undefined` when it names none. */
const startOf = (written: EvalCase): Date | undefined => {
  const { now } = written.given ?? {};
  return now === undefined ? undefined : new Date(now);
};

/**
 * The business time of a case's attempt (#886): virtual — pinned at `given.now`, moved by `passTime` — when
 * the case names an instant or scripts time; none otherwise, the business clock then runs as the runtime's.
 */
function timeOf(written: EvalCase): AttemptTime | undefined {
  const start = startOf(written);
  const isScripted = [...turnsOfCase(written), ...(written.variants ?? [])].some((turn) =>
    (turn.pauses ?? []).some(isPassTime),
  );
  return start === undefined && !isScripted ? undefined : attemptTimeOf(start);
}

/** What an attempt does, and what it is when a call it made was refused (#884). */
export interface AttemptBody<T> {
  readonly run: (own: SuiteRunParts) => Promise<T>;
  /** The attempt as failed by `error`; `ran`: what it gave, absent when it broke before it gave anything. */
  readonly refused: (error: EvalRunError, ran: T | undefined) => T;
}

/**
 * The run parts over a fresh instance of the application for one attempt (`isolateAttempts`, the
 * default): in-memory stores of its own, the suite's rate limits shared. The instance is closed
 * when `body` ends, however it ends. All of it lives inside the attempt's boundaries: a call they
 * refused fails the attempt, even when the component that made it caught the error.
 */
export async function withAttemptApp<T>(
  parts: SuiteRunParts,
  written: EvalCase,
  body: AttemptBody<T>,
): Promise<T> {
  const world = parts.boundaries?.worldOf(written);
  if (world === undefined) return onOwnInstance(parts, written, body.run);
  let ran: T;
  try {
    ran = await world.run(() => onOwnInstance({ ...parts, world }, written, body.run));
  } catch (error) {
    // an instance that could not start or close because it was refused: the refusal, not what came of it
    const refusal = world.refusal();
    if (refusal === undefined) throw error;
    return body.refused(refusal, undefined);
  }
  const refusal = world.refusal();
  return refusal === undefined ? ran : body.refused(refusal, ran);
}

async function onOwnInstance<T>(
  parts: SuiteRunParts,
  written: EvalCase,
  body: (own: SuiteRunParts) => Promise<T>,
): Promise<T> {
  const { isolation, world } = parts;
  if (isolation === undefined) return body(parts);
  // the attempt's wake-up hints are its own: the instance, its virtual worker and its run are started inside them
  return inOwnChildSignals(async () => {
    const time = timeOf(written);
    const change = attemptChangeOf(isolation.built, parts.suite.name, {
      ...(time === undefined ? {} : { time }),
      ...(isolation.idGenerator === undefined ? {} : { idGenerator: isolation.idGenerator }),
    });
    const built = await isolation.built.rebuild({
      ...change,
      options: (own) => change.options(world?.options(own) ?? own),
    });
    try {
      const workflow = built.workflows.find(
        (found) => found.deps.config.name === parts.start.workflow,
      );
      if (workflow === undefined)
        throw new Error(`${parts.suite.name}: its start is not built in ${built.assembled.name}`);
      const { idGenerator } = built.infrastructure;
      return await body({
        ...parts,
        app: built.app,
        deps: workflow.deps,
        bundle: workflow.bundle,
        newThreadId: () => idGenerator.newThreadId(),
        ...(time === undefined ? {} : { time }),
      });
    } finally {
      await built.app.close();
    }
  });
}
