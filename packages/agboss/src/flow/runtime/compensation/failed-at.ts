/** Where the failure came up, when the step has to come to the same place again before it is raised. */
export enum FailedAt {
  /** The step itself, or its join. */
  Step = "step",
  /** The launch the step dispatches: its join's `.onError` takes it. */
  Dispatch = "dispatch",
}
