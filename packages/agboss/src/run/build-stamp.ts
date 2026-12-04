/**
 * What a root execution's start asks of the instance's build (#1465): to be named on the execution's record, so a later
 * build can tell which build wrote what it rests under. `OwnBuild` is the instance's; a test's minimal deps have none.
 */
export interface ExecutionBuildStamp {
  /** Names this build on the execution; `false` when a build of a higher rank already took it. */
  readonly stamp: (tenantId: string, rootExecutionId: string) => Promise<unknown>;
}
