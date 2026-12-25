/**
 * What a root execution's start asks of the instance's build (#1465): to be named on the execution's record, so a later
 * build can tell which build wrote what it rests under. `OwnBuild` is the instance's; a test's minimal deps have none.
 */
export interface ExecutionBuildStamp {
  /**
   * Names this build on the execution; `false` when a build of a higher rank already took it. Under the `lease` the
   * instance holds, one that is over rejects with a hand-over and writes nothing (#1614).
   */
  readonly stamp: (
    tenantId: string,
    rootExecutionId: string,
    lease?: StampingLease,
  ) => Promise<unknown>;
}

/** The lease a build is written under: its token now, none while it is yielded. */
export interface StampingLease {
  readonly token: number | undefined;
}
