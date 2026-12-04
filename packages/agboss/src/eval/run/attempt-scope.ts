import type { EvalAttempt } from "../suite/attempts.js";
import { inOwnChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { attemptChangeOf } from "./attempt-isolation.js";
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

/**
 * The run parts over a fresh instance of the application for one attempt (`isolateAttempts`, the
 * default): in-memory stores of its own, the suite's rate limits shared. The instance is closed
 * when `body` ends, however it ends.
 */
export async function withAttemptApp<T>(
  parts: SuiteRunParts,
  body: (own: SuiteRunParts) => Promise<T>,
): Promise<T> {
  const { isolation } = parts;
  if (isolation === undefined) return body(parts);
  // the attempt's wake-up hints are its own: the instance, its virtual worker and its run are started inside them
  return inOwnChildSignals(async () => {
    const built = await isolation.built.rebuild(attemptChangeOf(isolation.built, parts.suite.name));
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
      });
    } finally {
      await built.app.close();
    }
  });
}
