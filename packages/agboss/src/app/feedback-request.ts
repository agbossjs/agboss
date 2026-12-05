/** What `app.recordFeedback` takes (#1030): what a person said of one kept execution. */
export interface ExecutionFeedbackRequest {
  /** The execution's tenant (the application's `tenantContext` makes it required). */
  readonly tenantId?: string;
  /** The root execution it is about. */
  readonly executionId: string;
  /** How good the execution was: from -1 (bad) to 1 (good). */
  readonly score: number;
  /** Who gave it or how, a label of up to 64 letters, digits, dots, underscores and hyphens (`thumbs`, `operator-review`). */
  readonly kind: string;
  /** Free-text tags (up to 20 of up to 64 characters), masked by the workflow's PII policies. */
  readonly tags?: readonly string[];
  /** Free text (up to 4000 characters), masked by the workflow's PII policies. */
  readonly comment?: string;
  /** What came of it for the person, a label like `kind`. */
  readonly outcome?: string;
}
