/** Where an output does not fit and how: the path and the check's code, never the value or a message that may quote it. */
export interface OutputIssue {
  readonly path: readonly PropertyKey[];
  readonly code: string;
}

/**
 * The cause of an "invalid output" (#1763): the tool has run, and what it gave does not fit its output DTO. An agent's loop tells it
 * from a tool that failed by this class: nobody can repair the output by calling again.
 */
export class InvalidToolOutputError extends Error {
  override name = "InvalidToolOutputError";
  readonly issues: readonly OutputIssue[];

  constructor(error: { readonly issues: readonly OutputIssue[] }) {
    super("the tool's output does not fit its output DTO");
    this.issues = error.issues.map(({ path, code }) => ({ path, code }));
  }
}
