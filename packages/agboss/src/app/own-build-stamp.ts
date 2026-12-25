import { ApplicationStoppingError } from "../core/errors.js";
import type { StampingLease } from "../run/build-stamp.js";
import type { BuildRef, BuildStore, StampOutcome } from "../turns/index.js";
import { currentDryRunScope } from "./dry-run-scope.js";
import { leaseExpiredError } from "./lease-lost.js";
import { UNREGISTERED_BUILD } from "./own-build.js";

/** Stamps `build` on an execution under its held lease (#1465, #1614); split from `own-build.ts`. */
export async function stampOwnBuild(
  target: {
    readonly records: Pick<BuildStore, "stampExecution">;
    readonly application: string;
    readonly unattestedReason: string | undefined;
    readonly isLeaseProven: boolean | undefined;
  },
  ref: BuildRef | undefined,
  tenantId: string,
  rootExecutionId: string,
  lease?: StampingLease,
): Promise<StampOutcome> {
  if (ref === undefined) throw new ApplicationStoppingError({ message: UNREGISTERED_BUILD });
  // #1620: a dry run takes the execution for this build and keeps nothing of it
  if (currentDryRunScope() !== undefined) return { isStamped: true, latest: ref };
  // a yielded lease has no token to prove: nothing is written under it
  if (lease !== undefined && lease.token === undefined) throw leaseExpiredError(rootExecutionId);
  return target.records.stampExecution({
    tenantId,
    rootExecutionId,
    application: target.application,
    build: ref,
    unattestedReason: target.unattestedReason,
    leaseToken: target.isLeaseProven === true ? lease?.token : undefined,
  });
}

/** Renews the instance liveness row and returns the updated build sequence if changed. */
export async function heartbeatBuildRow(
  records: Pick<BuildStore, "heartbeatBuild">,
  body: Parameters<BuildStore["heartbeatBuild"]>[0],
): Promise<number | undefined> {
  return records.heartbeatBuild(body);
}
