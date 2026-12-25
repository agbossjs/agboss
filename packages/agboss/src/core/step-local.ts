import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What the async context says of a step (#1894): its frame, its lease, the model call it is in. A step may call the
 * application about another execution, and the pass that call starts must take none of it over. So a context that belongs to
 * a step is a `StepLocal`, which `outsideStepLocals` leaves; a context that belongs to the whole call (a dry run, the test's
 * network) is a plain `AsyncLocalStorage`, kept, and named with its reason in `tests/core/step-local.test.ts`.
 */

const all: AsyncLocalStorage<unknown>[] = [];

/** A context that belongs to the step that opened it. */
export class StepLocal<T> extends AsyncLocalStorage<T> {
  constructor() {
    super();
    all.push(this);
  }
}

/**
 * `work` with no step's context around it: every `StepLocal` is as outside any step. Not by `exit`: before Node 24 the
 * first `run` inside it brings the step's value back for the rest of the work.
 */
export const outsideStepLocals = <T>(work: () => T): T =>
  all.reduce<() => T>((inner, local) => () => local.run(undefined, inner), work)();
