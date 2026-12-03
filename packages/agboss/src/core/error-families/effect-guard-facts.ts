/** What an `IdempotencyError.UnprotectedWrite` carries (#1459, ADR-0041): names only, never an argument or a result. */
export interface UnprotectedWriteFacts {
  /** The step that made the call, when one is running. */
  readonly component?: string | undefined;
  /** The service's class name. */
  readonly service: string;
  /** The port the step injected, when it did not inject the class. */
  readonly port?: string | undefined;
  /** What the service says it does. */
  readonly effect: string;
  /** `body`, `run-once`, `send`, `reconcile`, `is-definite-failure`, `fenced` or `poll`. */
  readonly scope: string;
}
