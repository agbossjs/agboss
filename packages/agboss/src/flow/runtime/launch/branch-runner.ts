import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { UsageRecord } from "../../../finops/usage.js";
import { runInFrame } from "../../context/frame.js";
import { visitTimerOf, type VisitSite } from "../visit-step.js";
import type { CompensationEntry } from "../../compensation.js";
import type { RuntimeGraph, RuntimeNode } from "../graph-model.js";
import { checkVisit } from "../limits.js";
import type { GraphNode, NodeRunner } from "../node-runner.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "../state.js";
import { inTreeSlot, startedVersionOf } from "../step-frame.js";
import { withCallsCutOff } from "../unknown-calls.js";
import { captureLateWrite, passWaitOf } from "../../../run/pass-wait.js";
import { isUndoableNode } from "../compensation/held-entries.js";
import { branchCleanupsRan } from "./branch-cleanup.js";
import type { VisitDeps } from "../visit.js";
import { recordBranchLostPasses } from "../lost-pass-records.js";
import {
  branchRecordOf,
  executionSignalOf,
  passThroughStops,
  type BranchErrors,
} from "./branch-end.js";
import { endedBranch } from "./branch-failed.js";
import {
  branchFrameOf,
  branchLaunchOf,
  branchStateOf,
  branchTicketOf,
  scheduledOf,
  withQuorumDeadline,
  type BranchLaunch,
} from "./branch-view.js";
import type { LiveLaunch } from "./launch-registry.js";
import { reportBranch } from "./launch-report.js";
import { arbiterDepsFor, liveLaunchOf, type BranchQuorumDeps } from "./branch-quorum.js";
import { leaveQuorum } from "./quorum-branch.js";
import { answeredEnd, answeredEntriesOf, markedAnswer } from "./branch-answer.js";
import { BranchStatus, type BranchTicket } from "./records.js";
import { settledEnd, type BranchEnd } from "./branch-settle.js";
import { gated, inSchedule, type ScheduledBranch } from "./branch-schedule.js";
import type { A2ACallRecord } from "../a2a-calls.js";
import type { EndedChildRecord } from "../child-records.js";
import type { PiiTokenMap } from "../../../pii/tokens.js";

/**
 * One branch of a launch (#273 S20, S21): one `Send` task. It takes a slot of the launch's
 * semaphore when it starts and frees it in `finally` — when it ends, fails, is cancelled or pauses —
 * checks the limits for its own visit, runs its node in its own frame (copy id, copy number, item),
 * and writes how it ended as a record: `Finished` with its value, `Skipped` for a step failure under
 * `.onError(E, skip())`, `Failed` (which aborts the launch, so its siblings end `Cancelled`) for
 * anything else — a limit too. Under a quorum (#279) its arbiter chain runs in the same slot and
 * frame, and the record carries the answer's verdict. A pause, a hand-over and a cancel of the
 * execution pass through LangGraph; everything else meets at the join.
 */

export interface BranchDeps extends VisitDeps, BranchQuorumDeps {
  readonly graph: RuntimeGraph;
  /** Where a failed branch's error waits for a join in a later pass of this process. */
  readonly branchErrors?: BranchErrors;
}

/** One branch's run: where it stands, and what it gave or spent so far. */
export interface BranchRun {
  readonly node: RuntimeNode;
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
  readonly ticket: BranchTicket;
  readonly owner: BranchLaunch;
  readonly live: LiveLaunch;
  readonly deps: BranchDeps;
  /** What its code paid services (`SpendRecorder`). */
  readonly services: UsageRecord[];
  /** The calls its code made to `@A2AAgent`s (#1609). */
  readonly a2aCalls: A2ACallRecord[];
  /** The child executions it ran that ended (a per-item child workflow, #263). */
  readonly children: EndedChildRecord[];
  /** A failed per-item child's PII tokens (#120): kept with its error. */
  piiTokens: PiiTokenMap;
  /**
   * A failed per-item child's undone entries (#340); the branch's own open ones when its arbiters
   * failed it after its node answered (#1281).
   */
  readonly compensations: CompensationEntry[];
  /** Its node's spend when its arbiters failed it after the node answered (#1281). */
  readonly answered: UsageRecord[];
  /** The branch as a test's scheduler sees it (#262 S33). */
  readonly scheduled: ScheduledBranch;
  /** Whether it passed its limits and ran as a step (agents only). */
  ranAsStep: boolean;
  /** The pass's budgets' `exhausted` signal it watches (#338), once its frame is made. */
  budgetStop?: AbortSignal;
  /** Where its visit ran, once its frame is made: a failure records its step there (#395 S6). */
  visited?: () => VisitSite;
  /** Closes the visit entry after any late write was captured (#1852). */
  leaveVisit?: () => void;
}

async function ran(run: BranchRun, runner: NodeRunner): Promise<BranchEnd> {
  const { node, ticket, deps, live } = run;
  const { nodeId } = ticket;
  const view = withQuorumDeadline(
    branchStateOf(run.state, run.owner.launch, ticket, live.spent),
    live.quorum === undefined ? undefined : run.owner.ticket.deadlineAt,
    live.quorum?.queued.excluded() ?? 0,
  );
  const { config, frame, signal, budgetStop } = branchFrameOf(run, view);
  run.visited = visitTimerOf(config, run.state.runId, { frame, node, state: view });
  run.budgetStop = budgetStop;
  const arbiterDeps = arbiterDepsFor({ ...deps, live, view, services: run.services, nodeId });
  const arbiters = { launch: run.owner.launch, deps: arbiterDeps };
  const gate = { scheduler: deps.scheduler, branch: run.scheduled, signal };
  // a slot of the tree (#264) after the launch's; a quorum's deadline excludes the wait (#279)
  const slot = { slots: deps.slots, graph: deps.graph, node, state: view, config, ...frame };
  const work = async () => {
    const passWait = passWaitOf(config);
    if (passWait?.isClosing === true) throw passWait.closedError();
    // the view's spend: the execution's at the launch plus the siblings that ended (#273 S71)
    const { component } = frame.step;
    run.ranAsStep = await checkVisit(view, node, deps.limits, deps.workflow, component);
    return runInFrame(frame, async () => {
      // the branch's own step frame closes before `answeredEntriesOf` / `markedAnswer` can abort the launch (#1341)
      const answered = await runInFrame(frame, () => gated(gate, () => runner(view, config)));
      // #1281: open before its arbiters run, so a failed mark carries them to the join
      const opened = await answeredEntriesOf(run, { view, frame, config }, answered);
      const done = { outcome: answered, entries: opened };
      return { ...done, marked: await markedAnswer(run, done, arbiters) };
    });
  };
  // #1850/#1852: stays open until `branchNode` finishes capturing any late write after abort
  run.leaveVisit = deps.stepEntries?.visits.enter(frame, { isUndoable: isUndoableNode(node) });
  const { outcome, marked, entries } = await withCallsCutOff(deps.compensation, frame, () =>
    inTreeSlot({ ...slot, watch: live.quorum?.queued }, work),
  );
  return answeredEnd(run, outcome, marked, entries, run.visited());
}

async function runBranch(run: BranchRun, runner: NodeRunner): Promise<BranchEnd> {
  const { live } = run;
  // first (#853): a branch cancelled before it runs keeps its lost passes too
  recordBranchLostPasses(run);
  await live.quorum?.ready;
  const stop = AbortSignal.any([
    executionSignalOf(run.config, run.state.runId),
    live.controller.signal,
  ]);
  const isTaken = await live.slots.acquire(stop);
  if (!isTaken) {
    passThroughStops(run.config, run.state.runId);
    leaveQuorum(live, run.ticket);
    return { status: BranchStatus.Cancelled, read: [], update: { usage: [...run.services] } };
  }
  run.deps.scheduler?.started(run.scheduled);
  try {
    return await ran(run, runner);
  } catch (error) {
    return await endedBranch(run, error);
  } finally {
    // wait for nested tool-call cleanups if an agent loop rejected early on abort (#1341)
    await branchCleanupsRan(run);
    live.slots.release();
  }
}

/** The LangGraph node of a branch node: it runs only as a launch's `Send`. */
export function branchNode(node: RuntimeNode, runner: NodeRunner, deps: BranchDeps): GraphNode {
  return async (state, config) => {
    const passWait = passWaitOf(config);
    if (passWait?.isClosing === true) throw passWait.closedError();
    const ticket = branchTicketOf(state);
    const owner = branchLaunchOf(state, deps.graph.launches);
    const live = liveLaunchOf(owner, state, config, deps);
    const scheduled = scheduledOf({ node, state, ticket, owner, live, graph: deps.graph });
    const run: BranchRun = {
      ...{ node, state, config, ticket, owner, live, deps, scheduled },
      ...{
        services: [],
        a2aCalls: [],
        children: [],
        piiTokens: {},
        compensations: [],
        answered: [],
        ranAsStep: false,
      },
    };
    try {
      const branch = (): Promise<BranchEnd> =>
        inSchedule(deps.scheduler, scheduled, () => runBranch(run, runner));
      const end = await (live.quorum?.withdrawal.during(branch) ?? branch());
      const settled = await settledEnd(run, end);
      await reportBranch(config, owner.ticket.launchId, ticket, settled);
      const record = branchRecordOf(owner.ticket.launchId, ticket.index, settled);
      const update: ExecutionStateUpdate = {
        ...settled.update,
        branchRecords: { add: [record] },
        next: owner.launch.joinNodeId,
        startedVersion: startedVersionOf(state, deps.workflow),
      };
      return captureLateWrite(config, deps.lateWrite, node.id, update);
    } finally {
      run.leaveVisit?.();
    }
  };
}
