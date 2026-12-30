import { joinedSpend } from "../../../finops/pass-spend.js";
import { isGraphInterrupt } from "../../../langchain-adapter/graph.js";
import { CarriedOrder, carryRecords } from "../carried-records.js";
import { carrierOf, stepScopeOf } from "../carried-scope.js";
import { markCarriedRecorded, unrecordedSpendOf } from "../carried-spend.js";
import { failedVisitOf } from "../visit-step.js";
import { failedEntriesOf } from "./branch-answer.js";
import {
  failureOfBranch,
  failedStatusOf,
  keptErrorOf,
  passThroughStops,
  tallyStopped,
} from "./branch-end.js";
import { failureWithCallsKept, passThroughUnsettled } from "./branch-loss.js";
import { abortLaunch, type BranchEnd } from "./branch-settle.js";
import { isSkippedBranch } from "./branch-skip.js";
import { branchVisitOf } from "./branch-view.js";
import { leaveQuorum } from "./quorum-branch.js";
import { BranchStatus } from "./records.js";
import type { BranchRun } from "./branch-runner.js";

/**
 * Handles a launch branch that threw: skipped, failed (aborting siblings), or cancelled by a
 * sibling (`branch-runner.ts`, #1852).
 */
export async function endedBranch(run: BranchRun, thrown: unknown): Promise<BranchEnd> {
  if (isGraphInterrupt(thrown)) throw thrown;
  const site = run.visited?.();
  const frame = site?.frame;
  const error = await failureWithCallsKept(run, carrierOf(thrown), frame);
  const scope = stepScopeOf(frame);
  tallyStopped(run, error, scope);
  passThroughStops(run.config, run.state.runId, error, frame);
  await passThroughUnsettled(run, error, frame);
  const { live, ticket } = run;
  // the spend the error carries is the original one's (an aborted loop's calls so far)
  const usage = joinedSpend(unrecordedSpendOf(error, scope), [...run.answered, ...run.services]);
  live.spent.push(...usage);
  const failure = failureOfBranch(run.budgetStop, error);
  const status = failedStatusOf({ live, ticket, isQuorum: live.quorum !== undefined }, failure);
  // an expired branch follows its launch: a quorum or `Skip` drops it, a plain `FailFast` launch fails
  const isDropped = live.quorum !== undefined || isSkippedBranch(ticket, failure);
  if (status === BranchStatus.Failed || (status === BranchStatus.Expired && !isDropped)) {
    live.errors.set(ticket.index, failure);
    run.deps.branchErrors?.keep(run.owner.ticket.launchId, ticket.index, failure);
    await abortLaunch(run);
  }
  leaveQuorum(live, ticket);
  run.compensations.push(...(await failedEntriesOf(run, site, error)));
  // what the failed branch's code recorded goes with its failure, like that of every step (#1609)
  carryRecords(error, { a2aCalls: run.a2aCalls }, CarriedOrder.After, scope);
  const update = { ...branchVisitOf(run), usage, ...failedVisitOf(site, error, usage) };
  // the join may fail with this same error: what it carried is the update's now
  markCarriedRecorded(error, scope);
  return { status, read: [], ...keptErrorOf(status, failure), update };
}
