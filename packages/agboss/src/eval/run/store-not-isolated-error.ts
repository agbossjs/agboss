import { causeOptionOf } from "../../core/errors.js";

/**
 * An eval run or a shadow replay that would reach a store of the application's own (#1609): a component injects it by its
 * class or behind a token of the project's, so no store in memory can take its place. Thrown before the store is
 * constructed or handed out: none is opened, read or written.
 */
export class EvalStoreError extends Error {
  override readonly name = "EvalStoreError";
  readonly code = "eval.store-not-isolated";
  /** The class that injects the store. */
  readonly component: string;
  /** The store's class, or its contract when only that is known. */
  readonly store: string;
  /** How the component takes the store. */
  readonly how: string;
  /** What to do instead, when there is something. */
  readonly instead?: string;

  constructor(options: {
    readonly component: string;
    readonly store: string;
    readonly how: string;
    readonly instead?: string;
    readonly cause?: unknown;
  }) {
    const { component, store, how, instead } = options;
    const advice = instead === undefined ? "" : ` — ${instead}`;
    super(
      `eval.store-not-isolated: ${component} ${how}: an attempt runs on stores in memory, and nothing in memory stands in for it, nor does a sandbox class in a suite of a workflow${advice}`,
      causeOptionOf(options.cause),
    );
    this.component = component;
    this.store = store;
    this.how = how;
    if (instead !== undefined) this.instead = instead;
  }
}
