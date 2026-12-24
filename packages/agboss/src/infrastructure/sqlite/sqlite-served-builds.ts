import type { BuildStore } from "../../turns/index.js";
import type { SqliteConnection } from "./sqlite-connection.js";

/**
 * The build store (#1465, ADR-0043) on a file other processes share: each call is one operation of the connection —
 * it waits for another process's lock asynchronously and tries again while SQLite answers busy (`SqliteConnection.serve`,
 * the policy of the lease and fence stores), and never meets a `runOnce` transaction of this process half way. Every
 * statement of the store is synchronous and takes the write lock first (`BEGIN IMMEDIATE`), so a busy answer means
 * nothing ran and the retry runs the call once. An instance registering, beating and stamping never answers
 * `database is locked`.
 */
export function servedBuildStore(store: BuildStore, connection: SqliteConnection): BuildStore {
  const on =
    <TArgs extends unknown[], TValue>(
      call: (...args: TArgs) => Promise<TValue>,
    ): ((...args: TArgs) => Promise<TValue>) =>
    (...args) =>
      connection.serve(() => call(...args));
  return {
    registerBuild: on(store.registerBuild),
    activateBuild: on(store.activateBuild),
    heartbeatBuild: on(store.heartbeatBuild),
    retireInstance: on(store.retireInstance),
    liveBuilds: on(store.liveBuilds),
    listBuilds: on(store.listBuilds),
    buildSequenceOf: on(store.buildSequenceOf),
    findSnapshot: on(store.findSnapshot),
    ensureSnapshot: on(store.ensureSnapshot),
    listSnapshots: on(store.listSnapshots),
    stampExecution: on(store.stampExecution),
    executionBuild: on(store.executionBuild),
    strandedRoots: on(store.strandedRoots),
    restingCounts: on(store.restingCounts),
    sweepSnapshots: on(store.sweepSnapshots),
    forgetExecutionBuilds: on(store.forgetExecutionBuilds),
    ...(store.unrecordedBuilds === undefined
      ? {}
      : { unrecordedBuilds: on(store.unrecordedBuilds) }),
  };
}
