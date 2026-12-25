import { inTenant } from "../flow/context/tenant-scope.js";
import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { errorChainOf } from "../core/error-causes.js";
import { ExecutionCancelledError } from "../core/errors.js";
import { ExecutionStoppedError, isPause } from "../app/lease-stopped.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
  ExecutionTreeValue,
} from "../infrastructure/execution-tree.repository.js";
import type { TreeMarks } from "../infrastructure/execution-lease-contract.js";
import { cancelledErrorOf } from "./cancelled-run.js";
import { InterruptMode } from "./interrupt-types.js";
import type { ExecutionLeases } from "./execution-leases.js";

/**
 * An operator's request to end a tree early, as the tree's keys and its lease row keep it
 * (#1341b): a cancel (`@agboss/cancel-request`, #360) or a stop (`@agboss/stop-request`). The key
 * is what every holder, take and look reads; the lease row's mark (`requestCancel`, `requestStop`)
 * is the durable fence behind it and the fallback when the key is not there (a request that died
 * between the two writes). `Cancel > Stop`: with both, the cancel is the request — unless the stop was asked while the
 * framework held the tree (`HELD_STOP_KEY`).
 */

/** The reserved key of a cancel request: `@agboss/` tree keys belong to the framework. */
export const CANCEL_REQUEST_KEY = "@agboss/cancel-request";

/** The reserved key of a stop asked while the framework held the tree (#1763): it ends the tree whatever was asked before. */
export const HELD_STOP_KEY = "@agboss/held-stop";

/** What an operator asked for. */
export enum InterruptKind {
  Cancel = "cancel",
  Stop = "stop",
}

/** A request found: its kind, how it reaches a step in flight, and the reason it was given. */
export interface InterruptRequest {
  readonly kind: InterruptKind;
  /** A cancel is always `Immediate`; a stop may be `AfterStep`. */
  readonly mode: InterruptMode;
  readonly reason?: string | undefined;
}

/** The value of a request key: when, by whom, and (a stop's) how and why. */
export interface RequestValue {
  /** `Stop` for a stop's request; none for a cancel's, whose value is as it was before #1341b. */
  readonly kind?: InterruptKind | undefined;
  readonly requestedAt: string;
  readonly ownerId: string | null;
  readonly mode?: InterruptMode | undefined;
  readonly reason?: string | undefined;
}

/**
 * An operator's reason (a cancel's, a stop's, a pause's or an unpause's) as the tree keeps it: through
 * the mask of the workflow's PII policy, as a reassignment's is — the status history, the lease row
 * and the request key never hold it raw.
 */
export async function maskedOperatorReason(
  deps: { readonly pii?: { readonly observability: { value(value: unknown): Promise<unknown> } } },
  tenantId: string,
  reason: string | undefined,
): Promise<string | undefined> {
  const mask = deps.pii?.observability;
  return reason === undefined || mask === undefined
    ? reason
    : ((await inTenant(tenantId, () => mask.value(reason))) as string);
}

/** The value a request key keeps: the fields it has, never an `undefined`. */
export const requestValueOf = (request: RequestValue): ExecutionTreeValue => ({
  ...(request.kind === InterruptKind.Stop ? { kind: request.kind } : {}),
  requestedAt: request.requestedAt,
  ownerId: request.ownerId,
  ...(request.mode === undefined ? {} : { mode: request.mode }),
  ...(request.reason === undefined ? {} : { reason: request.reason }),
});

/** A field of a stored value; none for a value that has no such field (text, a number, a list, `null`). */
const fieldOf = (value: ExecutionTreeValue, field: string): ExecutionTreeValue | undefined =>
  (value as Readonly<Record<string, ExecutionTreeValue>> | null)?.[field];

/** The request a key's value says: a stop names itself, any other value is a cancel (as before #1341b). */
function requestOf(value: ExecutionTreeValue): InterruptRequest {
  const kind =
    fieldOf(value, "kind") === InterruptKind.Stop ? InterruptKind.Stop : InterruptKind.Cancel;
  const mode = fieldOf(value, "mode");
  const reason = fieldOf(value, "reason");
  return {
    kind,
    mode:
      kind === InterruptKind.Stop && mode === InterruptMode.AfterStep
        ? InterruptMode.AfterStep
        : InterruptMode.Immediate,
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

/**
 * The request the tree's keys hold, cancel first; `undefined` when there is none or a store error
 * hides it (asked again later — a read that fails never ends a tree).
 */
export const interruptOf = (
  trees: ExecutionTreeRepository,
  tree: ExecutionTree,
  leases?: Pick<ExecutionLeases, "isCancelRequested">,
): Promise<InterruptRequest | undefined> =>
  interruptStrictOf(trees, tree, leases).catch(() => undefined);

/** `interruptOf`, a store error rethrown: for a look that must know whether the store answered (#1892). */
export async function interruptStrictOf(
  trees: ExecutionTreeRepository,
  tree: ExecutionTree,
  leases?: Pick<ExecutionLeases, "isCancelRequested">,
): Promise<InterruptRequest | undefined> {
  // one key holds the first request, a cancel or a stop: one read, as a cancel alone always took
  const found = await trees.findByIdInTree(tree, CANCEL_REQUEST_KEY);
  if (found === undefined) return undefined;
  const request = requestOf(found);
  // `Cancel > Stop`: a stop's key is outranked by a cancel that came after it, marked on the lease row
  const isOutranked =
    request.kind === InterruptKind.Stop && (await leases?.isCancelRequested(tree)) === true;
  return isOutranked ? { kind: InterruptKind.Cancel, mode: InterruptMode.Immediate } : request;
}

/** The request a tree's marks say, cancel first; `undefined` when they hold neither a cancel nor a stop. */
export function interruptOfMarks({
  isCancelRequested,
  stop,
  isHeldStop,
}: Pick<TreeMarks, "isCancelRequested" | "stop" | "isHeldStop">): InterruptRequest | undefined {
  if (isHeldStop === true)
    return { kind: InterruptKind.Stop, mode: stop?.mode ?? InterruptMode.AfterStep };
  if (isCancelRequested) return { kind: InterruptKind.Cancel, mode: InterruptMode.Immediate };
  return stop === undefined ? undefined : { kind: InterruptKind.Stop, mode: stop.mode };
}

/**
 * The request the tree's marks hold (#1117, #1341b), a store error rethrown: the read of a lease
 * take (#1238), where a mark that cannot be read must never count as none.
 */
export async function markedInterruptStrictOf(
  leases: Pick<ExecutionLeases, "markedOf">,
  tree: ExecutionTree,
): Promise<InterruptRequest | undefined> {
  return interruptOfMarks(await leases.markedOf(tree));
}

/**
 * The request the tree's lease row holds (#1117, #1341b): the durable marks, read when the keys
 * hold none — a cancel or a stop that died between its mark and its key. A store error reads as
 * none: a look of a sweep or a pass, asked again later (a take reads strictly, #1238).
 */
export const markedInterruptOf = (
  leases: Pick<ExecutionLeases, "markedOf">,
  tree: ExecutionTree,
): Promise<InterruptRequest | undefined> =>
  markedInterruptStrictOf(leases, tree).catch(() => undefined);

/** The operator's reason as an error keeps it: in `details`, which no report ever prints. */
const detailsOf = (
  reason: string | undefined,
): { readonly details?: { readonly reason: string } } =>
  reason === undefined ? {} : { details: { reason } };

/** The operator's reason a cancel or stop error carries, when it was given one. */
export function reasonOfError(error: unknown): string | undefined {
  const reason = isExecutionCancelled(error) ? error.details?.reason : undefined;
  return typeof reason === "string" ? reason : undefined;
}

/** Why a thread's execution ends: the abort reason of its run, and what its output and record say. */
export const interruptErrorOf = (
  request: Pick<InterruptRequest, "kind" | "reason">,
  threadId: string,
  place = "",
): ExecutionCancelledError =>
  request.kind === InterruptKind.Stop
    ? new ExecutionStoppedError({
        message: `thread "${threadId}" was stopped${place}`,
        ...detailsOf(request.reason),
      })
    : new ExecutionCancelledError({
        message: `thread "${threadId}" was cancelled${place}`,
        ...detailsOf(request.reason),
      });

/**
 * `error`, a tree's end by a stop or a cancel, with the operator's reason. A waiting parent's look (#1859) or a refused write
 * may end the tree before its watch reads the request: they know the mark on the lease row, which has no reason. `asked` reads
 * the request, only for an end without one; when it does not answer the tree ends without the reason.
 */
export async function withReasonAsked(
  error: unknown,
  asked: (() => Promise<Error | undefined>) | undefined,
): Promise<unknown> {
  if (!isExecutionCancelled(error) || isPause(error)) return error;
  if (reasonOfError(error) !== undefined) return error;
  const request = await asked?.().catch(() => undefined);
  const isSame = reasonOfError(request) !== undefined && isStop(request) === isStop(error);
  return isSame ? request : error;
}

/** Whether `error` is a stop (or caused by one): the end that undoes nothing. */
export function isStop(error: unknown): boolean {
  for (const current of errorChainOf(error, { limit: Number.POSITIVE_INFINITY }))
    if (current instanceof ExecutionStoppedError) return true;
  return false;
}

/** How a request reaches the step in flight: a stop's mode is read from its lease mark, where it escalates. */
export async function stopModeOf(
  request: InterruptRequest,
  leases: Pick<ExecutionLeases, "stopOf"> | undefined,
  tree: ExecutionTree,
): Promise<InterruptMode> {
  if (request.kind !== InterruptKind.Stop || leases === undefined) return request.mode;
  const marked = await leases.stopOf(tree).catch(() => undefined);
  return marked?.mode ?? request.mode;
}

/**
 * The request a cancelled tree ends with: the cancel — except when a stop was asked while the framework held the tree, the
 * way out when the undo of the cancel cannot go on (#1763). A key that cannot be read rejects, and is asked again later: a
 * stop undoes nothing, so one nobody could read must never let the undo run.
 */
async function outrankedOf(
  parts: { readonly trees: ExecutionTreeRepository; readonly leases: ExecutionLeases },
  tree: ExecutionTree,
  cancel: InterruptRequest,
): Promise<InterruptRequest> {
  const stop = await parts.trees.findByIdInTree(tree, HELD_STOP_KEY);
  if (stop !== undefined) return requestOf(stop);
  // the instance died between the row and the key
  const { isHeldStop } = await parts.leases.markedOf(tree);
  return isHeldStop === true ? { kind: InterruptKind.Stop, mode: InterruptMode.AfterStep } : cancel;
}

/**
 * Why the tree ends: the request its keys hold, else its lease row's marks (a request that died
 * between its mark and its key); with neither, a cancel (a run no recovery continues). A store error
 * is thrown: a stop nobody could read must never undo what the operator only stopped (#1152).
 */
export async function interruptCauseOf(
  parts: { readonly trees: ExecutionTreeRepository; readonly leases: ExecutionLeases },
  tree: ExecutionTree,
  threadId: string,
): Promise<ExecutionCancelledError> {
  const found =
    (await interruptStrictOf(parts.trees, tree, parts.leases)) ??
    (await markedInterruptStrictOf(parts.leases, tree));
  const request =
    found?.kind === InterruptKind.Cancel ? await outrankedOf(parts, tree, found) : found;
  return request === undefined ? cancelledErrorOf(threadId) : interruptErrorOf(request, threadId);
}

/** The reason a stopped execution's record gives (#1341b). */
export const STOPPED_STOP_REASON = "the run was stopped";
