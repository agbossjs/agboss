import { LimitError } from "../../core/error-families/limit-errors.js";
import type { FrameSpec } from "../context/frame.js";
import type { RuntimeNode } from "./graph-model.js";
import { keptUnknownCallsOf, routedUnknownOf } from "./unknown-calls.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { Clock } from "../../infrastructure/clock.js";
import {
  compensationsOfHeldVisit,
  compensationsOfVisit,
  mergeCompensations,
  type CompensationEntry,
} from "../compensation.js";
import type { BoundFailure } from "./compensation/bound-failure.js";
import { treeOfFrame } from "./compensation/held-entries.js";
import { passThroughHold } from "./compensation/lost-step.js";
import { countsAsStep } from "./limits.js";
import { caught } from "./visit-failure.js";
import { heldEntriesUndone, withHeldUndone } from "./compensation/held-on-error.js";
import { assertNotStopped } from "./compensation/stopped-tree.js";
import { FailedAt } from "./compensation/failed-at.js";
import type { StepErrorSite } from "./compensation/step-error-undo.js";
import type { ExecutionStateType, ExecutionStateUpdate } from "./state.js";
import type { VisitDeps } from "./visit.js";

/** A failed visit's own entries: a held-back undo action's owed undo run (#675), else its close. */
function failedCompensations(
  site: Parameters<typeof compensationsOfVisit>[0],
  deps: VisitDeps,
  held: {
    readonly isHeldBack: boolean;
    readonly clock: Clock;
    readonly state: ExecutionStateType;
    readonly failure: unknown;
  },
): ReturnType<typeof compensationsOfHeldVisit> {
  const { isHeldBack, clock, state, failure } = held;
  // #1713: the owed undo's DecisionModel / Embeddings read through the workflow's policies
  const run = { contexts: state.contexts, piiKey: state.piiKey, piiTokens: state.piiTokens };
  return isHeldBack
    ? compensationsOfHeldVisit({ ...site, clock, deps, run, failure })
    : compensationsOfVisit(site);
}

/**
 * A handled failure's update with its entries — a failed child's undone ones first (#340), the
 * visit's own after them — and the owed undo's spend after the visit's own (#675).
 */
function withOwnCompensations(
  handled: ExecutionStateUpdate,
  childEntries: readonly CompensationEntry[],
  own: {
    readonly compensations?: readonly CompensationEntry[] | undefined;
    readonly usage: readonly UsageRecord[];
  },
): ExecutionStateUpdate {
  const compensations = [...childEntries, ...(own.compensations ?? [])];
  const visitUsage = Array.isArray(handled.usage) ? handled.usage : [];
  const usage = [...visitUsage, ...own.usage];
  return { ...handled, usage, ...(compensations.length === 0 ? {} : { compensations }) };
}

/** What a handled failure's visit adds: the held children's undo (#1281), its own entries (#675). */
export async function handledFailure(
  handled: ExecutionStateUpdate,
  site: Parameters<typeof compensationsOfVisit>[0] & {
    readonly state: ExecutionStateType;
    readonly deps: VisitDeps;
    readonly clock: Clock;
    readonly isHeldBack: boolean;
    readonly reported: { readonly compensations: readonly CompensationEntry[] };
  },
): Promise<ExecutionStateUpdate> {
  const { deps, clock, isHeldBack, reported, state, frame, failure } = site;
  const own = await failedCompensations(site, deps, { isHeldBack, clock, state, failure });
  // #1281: what the step's finished children left open is undone before the side path runs
  const held = await heldEntriesUndone({
    ...{ state, frame, deps, clock, isHeldBack },
    cause: failure,
  });
  const entries = [...(held?.compensations ?? []), ...reported.compensations];
  const withHeld = { ...own, usage: [...(held?.usage ?? []), ...(own.usage ?? [])] };
  await goesOn(site, withHeld.usage);
  return withOwnCompensations(handled, entries, withHeld);
}

/** How far a visit came before it threw. */
export interface VisitRan {
  isStep: boolean;
  /** Its limits passed (#675): a limit thrown before held it back, it ran nothing. */
  isPastLimits: boolean;
  /** The failure an earlier pass of the visit undid for: raised again, the step did not run. */
  bound?: BoundFailure | undefined;
}

/** What a visit that threw `error` writes: handled by its `.onError`, or thrown on. */
export async function failedVisit(
  visit: Omit<
    Parameters<typeof compensationsOfVisit>[0],
    "scope" | "endedAt" | "parts" | "failure"
  > & {
    readonly state: ExecutionStateType;
    readonly deps: VisitDeps;
    readonly clock: Clock;
    readonly ran: VisitRan;
    readonly reported: Parameters<typeof caught>[3]["reported"];
    readonly signal: AbortSignal | undefined;
  },
  error: unknown,
): Promise<ExecutionStateUpdate> {
  const { node, state, frame, deps, clock, ran, reported, signal, startedAt } = visit;
  const { bound } = ran;
  await passThroughHold({ node, frame, parts: deps.compensation, signal }, error);
  const isAgain = bound !== undefined && !bound.isHeldBack;
  const ranAsStep = ran.isStep || (isAgain && countsAsStep(state, node));
  const at = { frame, node, state, startedAt, endedAt: clock.now() };
  const handled = caught(deps, at, error, { ranAsStep, reported }, signal);
  // #675: a limit thrown before the node ran held the visit back
  const isHeldBack = bound?.isHeldBack ?? (!ran.isPastLimits && error instanceof LimitError);
  const ended = { scope: state.scope, endedAt: clock.now() };
  const failed = { ...visit, parts: deps.compensation, ...ended };
  return handledFailure(handled, { ...failed, failure: error, isHeldBack });
}

/** No side path is taken in a stopped tree: the visit ends as stopped, what its undos spent in the ledger at once. */
async function goesOn(
  { frame, deps }: Pick<StepErrorSite, "frame" | "deps">,
  spent: readonly UsageRecord[],
): Promise<void> {
  if (frame.execution.lease === undefined) return;
  try {
    await assertNotStopped(frame.execution.lease, treeOfFrame(frame));
  } catch (error) {
    await deps.limits.budgets.record(spent);
    throw error;
  }
}

/**
 * #1281 (10): a launch stopped at its dispatch into its join's `.onError` (`maxItems`, the quorum
 * deadline's calendar) undoes what the children held before the side path, as a failed join does —
 * the entries this step just took from its own child too: `visited` is the step's update, its
 * entries open.
 */
export async function stoppedAtDispatch(
  visited: ExecutionStateUpdate,
  site: StepErrorSite,
): Promise<ExecutionStateUpdate> {
  const opened = Array.isArray(visited.compensations) ? visited.compensations : [];
  const compensations = mergeCompensations(site.state.compensations, opened);
  const at = { failedAt: FailedAt.Dispatch, state: { ...site.state, compensations } };
  const held = await heldEntriesUndone({ ...site, ...at });
  await goesOn(site, held?.usage ?? []);
  return withHeldUndone(visited, held);
}

/** What the visit failed with: a route for exactly a call of unknown outcome takes it (#1843); any other hold is thrown past every route. */
export async function failureOf(
  at: {
    readonly node: RuntimeNode;
    readonly frame: FrameSpec;
    readonly deps: VisitDeps;
    readonly signal: AbortSignal | undefined;
  },
  thrown: unknown,
): Promise<unknown> {
  const { node, frame, deps, signal } = at;
  const error = routedUnknownOf(node.exits, thrown) ?? thrown;
  await keptUnknownCallsOf(deps.compensation, frame, error);
  await passThroughHold({ node, frame, parts: deps.compensation, signal }, error);
  return error;
}
