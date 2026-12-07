import type { EvalAttempt } from "../suite/attempts.js";
import { inOwnChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { attemptChangeOf } from "./attempt-isolation.js";
import { attemptTimeOf, type AttemptTime } from "./attempt-time.js";
import { turnsOfCase, type EvalCase } from "../suite/cases.js";
import { isPassTime } from "../suite/pause-steps.js";
import type { SuiteRunParts } from "./case-run.js";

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
  found: { readonly case: string; readonly run: number; readonly variant?: number },
  workerId: string = FIRST_WORKER,
): EvalAttempt {
  const tail = found.variant === undefined ? "" : `/v${String(found.variant)}`;
  return {
    case: found.case,
    run: found.run,
    ...(found.variant === undefined ? {} : { variant: found.variant }),
    workerId,
    attemptId: `${suite}/${found.case}/${String(found.run)}${tail}`,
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

/**
 * The run parts over a fresh instance of the application for one attempt (`isolateAttempts`, the
 * default): in-memory stores of its own, the suite's rate limits shared. The instance is closed
 * when `body` ends, however it ends.
 */
export async function withAttemptApp<T>(
  parts: SuiteRunParts,
  written: EvalCase,
  body: (own: SuiteRunParts) => Promise<T>,
): Promise<T> {
  const { isolation } = parts;
  if (isolation === undefined) return body(parts);
  // the attempt's wake-up hints are its own: the instance, its virtual worker and its run are started inside them
  return inOwnChildSignals(async () => {
    const time = timeOf(written);
    const built = await isolation.built.rebuild(
      attemptChangeOf(isolation.built, parts.suite.name, {
        ...(time === undefined ? {} : { time }),
        ...(isolation.idGenerator === undefined ? {} : { idGenerator: isolation.idGenerator }),
      }),
    );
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
