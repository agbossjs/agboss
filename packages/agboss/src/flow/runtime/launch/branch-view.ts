import { joinedSpend } from "../../../finops/pass-spend.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { interruptServicesOf } from "../interrupt-services.js";
import { extractRunContext } from "../../../core/run-context.js";
import { branchConfigOf, branchSignalOf, budgetStopOf, withBudgetStop } from "./branch-signal.js";

export { branchConfigOf };
import type { UsageRecord } from "../../../finops/usage.js";
import { slotOfDto, slotOfValue } from "../../analyse/scope.js";
import type { ScopeRecords } from "../records.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "../state.js";
import type { FrameSpec } from "../../context/frame.js";
import type { CompensationEntry } from "../../compensation.js";
import type { PiiTokenMap } from "../../../pii/tokens.js";
import { a2aRecordersOf } from "../pause-calls.js";
import type { A2ACallRecord } from "../a2a-calls.js";
import type { EndedChildRecord } from "../child-records.js";
import { stepFrameAt } from "../step-frame.js";
import type { VisitDeps } from "../visit.js";
import type { LiveLaunch } from "./launch-registry.js";
import type { BranchTicket, LaunchTicket } from "./records.js";
import type { RuntimeLaunch } from "./runtime-launch.js";
import type { RuntimeGraph, RuntimeNode } from "../graph-model.js";
import { readInput } from "../scope.js";
import { handledErrorFrame } from "../handled-error-frame.js";
import { budgetServicesOf, countedServiceSpend } from "../limits.js";
import type { ScheduledBranch } from "./branch-schedule.js";

/**
 * What one branch of a launch sees (#273): the scope at the launch — plus, in a per-item run, its
 * item as the latest single `XDto` (its `valueId` the list's: the run counts as reading the list) —
 * the visit and steps its ticket counted, the spend of its siblings that ended, and a signal that
 * the launch's `FailFast` abort and the execution's own cancel both stop.
 */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const isTicket = (value: unknown): value is BranchTicket =>
  isRecord(value) &&
  typeof value.index === "number" &&
  typeof value.node === "string" &&
  typeof value.nodeId === "string";

/** The branch a `Send` carries next to the state (LangGraph boundary: checked, not cast). */
export function branchTicketOf(input: object): BranchTicket {
  const ticket: unknown = Reflect.get(input, "branch");
  if (!isTicket(ticket)) throw new TypeError("a launch branch ran without its ticket");
  return ticket;
}

/** The `Send` input of one branch: the state at the launch and the branch's ticket. */
export interface BranchInput extends ExecutionStateType {
  readonly branch: BranchTicket;
}

export const branchInputOf = (state: ExecutionStateType, branch: BranchTicket): BranchInput => ({
  ...state,
  branch,
});

/** The scope with a per-item run's item as the latest single value of its class. */
function withItem(scope: ScopeRecords, launch: RuntimeLaunch, ticket: BranchTicket): ScopeRecords {
  const { items } = launch.launch;
  if (ticket.itemIndex === undefined || items === undefined) return scope;
  const { element } = items;
  const list = scope[slotOfValue(items)];
  if (typeof element !== "function" || list === undefined || !Array.isArray(list.value))
    return scope;
  const slot = slotOfDto(element);
  const value: unknown = (list.value as readonly unknown[])[ticket.itemIndex];
  const { valueId, producer, builtFrom } = list;
  return { ...scope, [slot]: { valueId, slot, producer, value, builtFrom } };
}

/** The state one branch runs on. */
export function branchStateOf(
  state: ExecutionStateType,
  launch: RuntimeLaunch,
  ticket: BranchTicket,
  spentBySiblings: readonly UsageRecord[],
): ExecutionStateType {
  return {
    ...state,
    scope: withItem(state.scope, launch, ticket),
    visits: { ...state.visits, [ticket.node]: ticket.visitNumber - 1 },
    steps: ticket.stepsBefore,
    usage: joinedSpend(state.usage, spentBySiblings),
  };
}

/**
 * The branch's state with its quorum's deadline in its contexts (#945): `quorumDeadlineAt`, the
 * ticket's deadline moved by the time its branches waited in the tree's queue so far, and the
 * smaller one when an enclosing quorum set one (a child's state brings its parent's). A pause the
 * branch asks is bound by it.
 */
export function withQuorumDeadline(
  state: ExecutionStateType,
  deadlineAt: number | undefined,
  queuedFor: number,
): ExecutionStateType {
  if (deadlineAt === undefined) return state;
  const own = new Date(deadlineAt + queuedFor).toISOString();
  // the earlier of the two (an ISO text sorts as its instant): an inner quorum never outlasts the one around it
  const [quorumDeadlineAt = own] = [own, state.contexts.quorumDeadlineAt ?? own].sort();
  return { ...state, contexts: { ...state.contexts, quorumDeadlineAt } };
}

/** The launch a branch belongs to (the state's ticket and its graph launch). */
export interface BranchLaunch {
  readonly ticket: LaunchTicket;
  readonly launch: RuntimeLaunch;
}

/** The launch in flight and its graph launch; a branch without one is a framework error. */
export function branchLaunchOf(
  state: ExecutionStateType,
  launches: readonly RuntimeLaunch[],
): BranchLaunch {
  const ticket = state.launch;
  const launch = launches.find((candidate) => candidate.key === ticket?.key);
  if (ticket === null || launch === undefined)
    throw new TypeError("a launch branch ran without the launch in flight");
  return { ticket, launch };
}

/** Where a branch runs, as its scheduler is told about it. */
export interface ScheduledSite {
  readonly node: RuntimeNode;
  readonly state: ExecutionStateType;
  readonly ticket: BranchTicket;
  readonly owner: BranchLaunch;
  readonly live: { readonly spent: readonly UsageRecord[] };
  readonly graph: RuntimeGraph;
}

/** The branch as a test's scheduler sees it (#262 S33): what it runs and, when asked, what it reads. */
export function scheduledOf(site: ScheduledSite): ScheduledBranch {
  const { node, ticket, owner } = site;
  return {
    launchId: owner.ticket.launchId,
    index: ticket.index,
    nodeId: ticket.nodeId,
    component: node.component,
    input: () => {
      const view = branchStateOf(site.state, owner.launch, ticket, site.live.spent);
      return readInput(site.graph, node, view).fields;
    },
  };
}

/**
 * The frame one branch of a launch runs in (#273, #280): its config — the signal of the execution
 * and of the launch — and its step: copy id, copy number, item, and the services its code reports
 * to (spend, ended children, a failed child's PII tokens) and reads its input from. An exhausted
 * budget (#338) is not on the config — LangGraph would drop the branch's state, its spend with it —
 * but on its step's `executionContext.signal` and on every model and tool call (the agent loop's
 * own `budgets.exhausted`): its calls stop, its loop fails at its next check with the spend so far.
 */

/** A branch's config, the frame of its step and the signals it watches. */
export interface BranchFrame {
  readonly config: RunnableConfig;
  readonly frame: FrameSpec;
  /** The execution's and the launch's stops: what its config and a test's completion gate carry. */
  readonly signal: AbortSignal;
  /**
   * The pass's budgets' `exhausted` signal, when the branch started before a tally exhausted one
   * (#338): its abort stops the branch's in-flight calls, and the branch fails with its reason.
   */
  readonly budgetStop?: AbortSignal;
}

/** What a branch's frame is made from: its run so far. */
export interface BranchFrameRun {
  readonly node: RuntimeNode;
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
  readonly ticket: BranchTicket;
  readonly live: LiveLaunch;
  readonly deps: VisitDeps;
  readonly services: UsageRecord[];
  /** The calls its code made to `@A2AAgent`s (#1609). */
  readonly a2aCalls: A2ACallRecord[];
  readonly children: EndedChildRecord[];
  piiTokens: PiiTokenMap;
  /** A failed per-item child's undone entries (#340): kept with its error. */
  readonly compensations: CompensationEntry[];
}

/** A run's bookkeeping: its path entry, step, children; the node's visit is counted by the join. */
export const branchVisitOf = (
  run: BranchFrameRun & { readonly ranAsStep: boolean },
): ExecutionStateUpdate => ({
  path: [run.ticket.nodeId],
  steps: run.ranAsStep ? 1 : 0,
  children: [...run.children],
  piiTokens: run.piiTokens,
  ...(run.compensations.length === 0 ? {} : { compensations: [...run.compensations] }),
});

/** The branch's config (its signal: the execution's and the launch's) and its step frame. */
export function branchFrameOf(run: BranchFrameRun, view: ExecutionStateType): BranchFrame {
  const { node, ticket, deps, live } = run;
  const { run: execution } = extractRunContext(run.config, run.state.runId);
  const ownSignal = execution.executionSignal ?? execution.signal;
  const budgetStop = budgetStopOf(deps);
  const signal = branchSignalOf(execution.signal, live.controller.signal, execution.lease?.signal);
  const config = branchConfigOf(run.config, signal, run.state.runId, ownSignal);
  const { visitNumber, nodeId, copyNumber, itemIndex } = ticket;
  const at = { node, visitNumber, nodeId, copyNumber };
  const site = itemIndex === undefined ? at : { ...at, itemIndex };
  const base = {
    ...withBudgetStop(stepFrameAt(site, view, config, deps), budgetStop),
    ...handledErrorFrame(view, node, true),
    whole: ownSignal,
    hold: {},
  };
  const { clock } = extractRunContext(run.config, run.state.runId);
  const interrupts = interruptServicesOf(base, {
    timeout: deps.compensation?.interruptTimeout,
    sleep: (delay, until) => clock.sleep(delay, until),
    now: () => clock.monotonicNow(),
    observer: deps.observer,
  });
  const services = {
    reportUsage: (record: UsageRecord): void => {
      run.services.push(countedServiceSpend(deps.limits, node, view.path, record));
    },
    tally: (record: UsageRecord, isLate?: boolean): UsageRecord =>
      countedServiceSpend(deps.limits, node, view.path, record, isLate),
    recordChild: (record: EndedChildRecord): void => {
      run.children.push(record);
    },
    ...a2aRecordersOf(run.a2aCalls),
    keepPiiTokens: (tokens: PiiTokenMap): void => {
      run.piiTokens = { ...run.piiTokens, ...tokens };
    },
    keepCompensations: (entries: readonly CompensationEntry[]): void => {
      run.compensations.push(...entries);
    },
    input: () => readInput(deps.graph, node, view).fields,
    executionSignal: ownSignal,
    ...budgetServicesOf(deps.limits),
  };
  return {
    config,
    frame: { ...base, services: { ...services, ...interrupts } },
    signal,
    ...(budgetStop === undefined ? {} : { budgetStop }),
  };
}
