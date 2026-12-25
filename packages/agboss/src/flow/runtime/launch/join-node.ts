import type { RuntimeGraph } from "../graph-model.js";
import type { GraphNode } from "../node-runner.js";
import type { ExecutionStateUpdate } from "../state.js";
import type { VisitDeps } from "../visit.js";
import { finishedOf } from "./join-values.js";
import { failedJoined, failedQuorum, failingRecordOf } from "./join-failure.js";
import { joinedValues, type JoinContext } from "./join-write.js";
import type { LaunchRegistry, LiveLaunch } from "./launch-registry.js";
import type { BranchErrors } from "./branch-end.js";
import {
  BranchStatus,
  type BranchOutcomeRecord,
  type LaunchRecord,
  type LaunchTicket,
} from "./records.js";
import type { PauseStores } from "./withdrawn-pauses.js";
import {
  decideQuorum,
  excludedBranchesOf,
  quorumNotReachedError,
  reportQuorum,
} from "./quorum-join.js";
import {
  CompensationEntryStatus,
  compensationsOfFailedJoin,
  type FailedJoinUndo,
} from "../../compensation.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { errorRecordOf } from "../../../core/error-record.js";
import { lazyLoad } from "../../../infrastructure/clock.js";
import type { BoundLaunch } from "../compensation/bound-failure.js";
import { stepFrameAt } from "../step-frame.js";
import type { ExecutionStateType } from "../state.js";
import type { StepEntries } from "../step-entries.js";
import type { Class } from "../../../components/injection.js";
import type { GraphDeps } from "../../../graph/deps.js";
import type { RuntimeLaunch } from "./runtime-launch.js";

/**
 * The join of a launch (#273 S20): a LangGraph node of its own, run once after every branch ended.
 * It reads only its own launch's records (a launch inside a loop never sees an earlier pass's),
 * drops them, records the launch for `result.launches`, and goes on — on the main path with the
 * branches' values written into the scope at once (one outdating cascade), or, when a branch
 * failed, into the most specific `.onError(E, …)` by the error's class and cause chain. No
 * handler: the execution fails with the branch's error as it was thrown. A quorum join (#279)
 * decides from the records (`quorum-join.ts`) and writes only the counted answers.
 */

export interface JoinDeps extends VisitDeps {
  readonly graph: RuntimeGraph;
  readonly registry: LaunchRegistry;
  /** A failed branch's error from an earlier pass of this process (#267 AC10). */
  readonly branchErrors?: BranchErrors;
  /** Where a failed join's undo actions come from (#340), and the instance's running steps. */
  readonly container: { readonly get: <T>(token: Class<T>) => T };
  readonly stepEntries?: StepEntries | undefined;
  /** The pause stores: a failed join tells the branches that answered (#945). */
  readonly pauses?: PauseStores;
  /** A child workflow's deps (#1281b): where an entry its finish moved up to a branch undoes. */
  readonly childDepsOf?: ((workflow: Class) => GraphDeps<string> | undefined) | undefined;
}

const byIndex = (first: BranchOutcomeRecord, second: BranchOutcomeRecord): number =>
  first.index - second.index;

/** What a quorum made of a branch's answer (#279), as `result.launches` shows it. */
const verdictOf = ({ verdict, acceptedSequence, rejectedBy }: BranchOutcomeRecord) => ({
  ...(verdict === undefined ? {} : { verdict }),
  ...(acceptedSequence === undefined ? {} : { acceptedSequence }),
  ...(rejectedBy === undefined ? {} : { rejectedBy }),
});

function launchRecordOf(
  ticket: LaunchTicket,
  records: readonly BranchOutcomeRecord[],
): LaunchRecord {
  return {
    launch: ticket.launchId,
    items: ticket.items,
    taken: ticket.taken,
    branches: ticket.branches.map((branch) => {
      const record = records.find((candidate) => candidate.index === branch.index);
      return {
        nodeId: branch.nodeId,
        copyNumber: branch.copyNumber,
        ...(branch.itemIndex === undefined ? {} : { itemIndex: branch.itemIndex }),
        status: record?.status ?? BranchStatus.Cancelled,
        ...(record?.error === undefined ? {} : { error: record.error }),
        ...(record === undefined ? {} : verdictOf(record)),
      };
    }),
  };
}

/** One visit of each launched node: the launch is one pass through it, however many runs. */
const visitsOf = (ticket: LaunchTicket): Record<string, number> =>
  Object.fromEntries(ticket.branches.map((branch) => [branch.node, 1]));

/** The join's context with its quorum's time in the tree's queue (#264), read in this process. */
const queuedOf = (context: JoinContext, live: LiveLaunch | undefined): JoinContext => ({
  ...context,
  queuedFor: live?.quorum?.queued.excluded() ?? 0,
});

/** What the excluded branches' undo adds to the join's own update: its entries and spend, after the join's. */
function withUndone(joined: ExecutionStateUpdate, undone: FailedJoinUndo): ExecutionStateUpdate {
  if (undone.compensations === undefined) return {};
  const usage = [...(Array.isArray(joined.usage) ? joined.usage : []), ...(undone.usage ?? [])];
  const compensations = [
    ...(Array.isArray(joined.compensations) ? joined.compensations : []),
    ...undone.compensations,
  ];
  return { usage, compensations };
}

/** A quorum join: decided from the records, reported, then on with the counted answers or failed. */
async function quorumJoined(
  launch: RuntimeLaunch,
  ticket: LaunchTicket,
  records: readonly BranchOutcomeRecord[],
  context: JoinContext,
  leftOut: ReadonlySet<number>,
): Promise<ExecutionStateUpdate> {
  const site = { launch, ticket, records, ...context };
  const decision = decideQuorum(site);
  const launches = [{ ...launchRecordOf(ticket, records), ...decision.extra }];
  const [record] = launches;
  if (record !== undefined) await reportQuorum(site, decision, record);
  if (decision.reached === undefined) {
    const failing = { state: site.state, config: site.config, ticket, deps: site.deps, records };
    const failed = await failedQuorum(launch, quorumNotReachedError(site, decision), failing);
    return { launches, ...failed };
  }
  const { edge } = decision.reached;
  // a branch an earlier pass left out and undid is no answer any more, however the quorum is decided now
  const counted = decision.reached.counted.filter((record) => !leftOut.has(record.index));
  const excluded = new Set([...excludedBranchesOf(ticket, decision), ...leftOut]);
  const unwind = { state: site.state, config: site.config, ticket, deps: site.deps };
  // only the branches a quorum went on without are undone, once each, by their compensation keys (#1281)
  const undone =
    excluded.size === 0
      ? {}
      : await compensationsOfFailedJoin({ ...unwind, cause: undefined, excluded });
  const joined = await joinedValues(launch, edge, ticket, counted, context);
  return { launches, ...joined, ...withUndone(joined, undone) };
}

/** What an earlier pass of this join undid for (`bound-failure.ts`), read only where an entry is open. */
async function boundLaunch({ state, config, ticket, deps }: LaunchAt): Promise<BoundLaunch> {
  const isOpen = state.compensations.some((entry) => entry.status === CompensationEntryStatus.Open);
  const node = deps.graph.nodes.get(ticket.launcher);
  if (!isOpen || node === undefined || deps.compensation?.trees === undefined)
    return { excluded: new Set() };
  const { boundLaunchOf } = await lazyLoad(import("../compensation/bound-failure.js"));
  const frame = stepFrameAt({ node, visitNumber: ticket.visitNumber }, state, config, deps);
  return boundLaunchOf({ launchId: ticket.launchId, frame, parts: deps.compensation });
}

/** Where a join fails: its launch, its state and what its branches left. */
interface LaunchAt {
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
  readonly ticket: LaunchTicket;
  readonly deps: JoinDeps;
  readonly records: readonly BranchOutcomeRecord[];
}

/** The join of a launch an earlier pass failed and undid for: the same failure, whatever its records would give now. */
function failedAgain(
  launch: RuntimeLaunch,
  failed: BranchOutcomeRecord | undefined,
  failure: Error,
  site: LaunchAt,
): Promise<ExecutionStateUpdate> {
  if (failed === undefined) return failedQuorum(launch, failure, site);
  const record = { ...failed, error: errorRecordOf(failure) };
  return failedJoined(launch, { record, thrown: failure }, site);
}

/** The LangGraph node joining `launch`. */
export function joinNode(launch: RuntimeLaunch, deps: JoinDeps): GraphNode {
  return async (state, config) => {
    const ticket = state.launch;
    if (ticket?.key !== launch.key)
      throw new TypeError(`${launch.joinNodeId} ran without its launch in flight`);
    const records = state.branchRecords
      .filter((record) => record.launchId === ticket.launchId)
      .sort(byIndex);
    const live = deps.registry.find(ticket.launchId);
    deps.registry.remove(ticket.launchId);
    const thrownOf = (index: number): unknown =>
      live?.errors.get(index) ?? deps.branchErrors?.find(ticket.launchId, index);
    const done = {
      visits: visitsOf(ticket),
      launch: null,
      branchRecords: { drop: ticket.launchId },
      launches: [launchRecordOf(ticket, records)],
    };
    const failed = failingRecordOf(launch, ticket, records);
    const thrown = failed === undefined ? undefined : thrownOf(failed.index);
    deps.branchErrors?.forgetLaunch(ticket.launchId);
    const site = { state, config, ticket, deps, records };
    const bound = await boundLaunch(site);
    if (bound.failure !== undefined)
      return { ...done, ...(await failedAgain(launch, failed, bound.failure, site)) };
    if (failed !== undefined) {
      return { ...done, ...(await failedJoined(launch, { record: failed, thrown }, site)) };
    }
    const context = config === undefined ? { state, deps } : { state, config, deps };
    if (launch.quorum !== undefined) {
      const at = queuedOf(context, live);
      return { ...done, ...(await quorumJoined(launch, ticket, records, at, bound.excluded)) };
    }
    const finished = finishedOf(records);
    return { ...done, ...(await joinedValues(launch, launch.join, ticket, finished, context)) };
  };
}
