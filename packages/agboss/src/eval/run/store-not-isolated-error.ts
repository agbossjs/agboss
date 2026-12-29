/**
 * An eval run or a shadow replay that would reach a store of the application's own (#1609): a component injects it by its
 * class or behind a token of the project's, so no store in memory can take its place. Thrown before anything of the
 * application is constructed: no store is opened, read or written.
 */
export class EvalStoreError extends Error {
  override readonly name = "EvalStoreError";
  readonly code = "eval.store-not-isolated";
  /** The class that injects the store. */
  readonly component: string;
  /** The store's class, or its contract when only that is known. */
  readonly store: string;

  /** `how` the component takes the store, and what to do `instead`. */
  constructor(options: {
    readonly component: string;
    readonly store: string;
    readonly how: string;
    readonly instead?: string;
  }) {
    const { component, store, how, instead } = options;
    const advice = instead === undefined ? "" : ` — ${instead}`;
    super(
      `eval.store-not-isolated: ${component} ${how}: an attempt runs on stores in memory, and nothing in memory stands in for it${advice}`,
    );
    this.component = component;
    this.store = store;
  }
}
