import { createHash } from "node:crypto";
import { effectUndone, unissuedKey } from "./idempotency-errors.js";
import type { EffectKey } from "./effect-key.js";
import { cancelTreeOf } from "./issued-keys.js";

/**
 * What a record under a business key keeps of its undo and of who relies on it (#1621), as plain rules a store applies inside its
 * fenced transaction. An effect is undone by the execution that made it; another one may have been given its result meanwhile,
 * and stands on it. So the two exclude each other in the store: a result is given to another execution only together with a note
 * that this one relies on it, and an undo begins only with a mark, which is refused while somebody relies. Both writes are one
 * compare-and-set on the record, so of two at the same moment one sees the other.
 */

/** How far the undo of a recorded effect is; none: it was never asked for. */
export enum EffectUndoState {
  /** The undo is under way or over, whatever came of it: no call under the key is answered or sent again. */
  Begun = "begun",
  /** The undo must not run, a person decides: the listed executions keep the effect, nobody new is given it. */
  Refused = "refused",
}

/** An execution that was given another one's effect. */
export interface Reliant {
  readonly executionId: string;
  readonly rootExecutionId: string;
}

/** A visit of a step: one run of a node in its execution, the same one when it runs again after a crash. */
export interface VisitOfStep {
  readonly nodeId: string;
  readonly visitNumber: number;
  /** Which item, for a step launched once per item of a list. */
  readonly itemIndex?: number | undefined;
}

/** The execution that is given an effect, and the visit of it that is. */
export interface ReliantVisit extends Reliant {
  readonly visit: VisitOfStep;
}

/** Who relies on an effect: at least these. */
export interface ReliedBy {
  readonly executions: readonly Reliant[];
  /**
   * How often it was given to an execution when the list was full. Who that was is not known, so it keeps any undo from running,
   * and none of them is given it again once the undo is refused.
   */
  readonly unlistedReliances?: number;
  /**
   * The other visits of the execution that made the effect that were given it: they keep the undo of a part of that execution from
   * running, never the undo of all of it. At most `RELIANTS_MAX`, in a list of their own.
   */
  readonly visits?: readonly VisitOfStep[];
  /** How often it was given to such a visit when that list was full: like a visit that still stands. */
  readonly unlistedVisits?: number;
}

/** What a store keeps with the record, each in a place of its own: no other write of the record touches it. */
export interface EffectUndoFacts {
  readonly undoState?: EffectUndoState | undefined;
  /** Which step's undo asked for it first (`UndoMarkRequest.by`): written with the first `undoState`, never changed. */
  readonly undoBegunBy?: string | undefined;
  readonly reliedBy?: ReliedBy | undefined;
}

/** What `markUndoBegun` asks for. */
export interface UndoMarkRequest {
  /**
   * Whose effect it must still be: the `attemptOwner` of an outbound call, the `executionId` of a `runOnce` record's origin.
   * Absent only for `isHeld`, when nobody can say.
   */
  readonly maker?: string | undefined;
  /**
   * The step visit whose undo asks: a digest of 64 hex characters (`undoerOf`). Two steps of one execution can have got one effect;
   * only the undo that asked first ever runs for it, also after a crash.
   */
  readonly by: string;
  /** The undo will not run, a person decides: the record is marked `Refused`, whoever relies on it. */
  readonly isHeld?: true;
  /** The undo is part of the end of the key's whole tree: an execution of that tree that relies on the effect ends with it. */
  readonly isWholeRoot?: true;
  /** The undo is part of the end of the execution that made the effect: its own visits end with it. */
  readonly isWholeExecution?: true;
  /** The visits of that execution that do not stand any more: undone by the same undo or before it, or failed. */
  readonly fallenVisits?: readonly VisitOfStep[];
}

/** What `relyOn` asks for. */
export interface RelianceRequest {
  /** The effect is the execution's own, made by another visit of it: the visit is noted, not the execution. */
  readonly isOwnExecution?: true;
}

/** What became of the mark. Only `Marked` lets the undo run. */
export enum UndoMark {
  /** Written, now or by an earlier try. */
  Marked = "marked",
  /** No record: it expired, so nobody can say who was given the effect. */
  Missing = "missing",
  /** Another execution made the effect meanwhile. Nothing written. */
  OtherOwner = "other-owner",
  /** The call is still pending: nobody knows whether it took effect. Nothing written. */
  Pending = "pending",
  /** Another step of the same execution asked first: its undo undoes the effect, or a person was asked for it. Nothing written. */
  AlreadyBegun = "already-begun",
  /** Other executions rely on it: marked `Refused`. */
  ReliedOn = "relied-on",
}

export type UndoMarkAnswer =
  | { readonly mark: Exclude<UndoMark, UndoMark.ReliedOn | UndoMark.AlreadyBegun> }
  /** `begunBy`: the `UndoMarkRequest.by` of the first one. */
  | { readonly mark: UndoMark.AlreadyBegun; readonly begunBy: string | undefined }
  | { readonly mark: UndoMark.ReliedOn; readonly reliedBy: ReliedBy };

/** Whether an execution may rely on what another one did. */
export enum Reliance {
  /** It may, and the record says so from now on. */
  Relied = "relied",
  /** The effect is undone, or an undo of it waits for a person. */
  Undone = "undone",
  /** No record any more. */
  Missing = "missing",
}

/** What `relyOn` answers: with the record, as the transaction that wrote the note saw it. */
export type EffectReliance<TRecord> =
  | { readonly reliance: Reliance.Relied; readonly record: TRecord }
  | { readonly reliance: Exclude<Reliance, Reliance.Relied> };

/** What a store found for the mark: the facts it keeps, and the record's own. */
export interface FoundForUndo extends EffectUndoFacts {
  /** As `UndoMarkRequest.maker` names it. */
  readonly maker: string | undefined;
  readonly isPending?: boolean | undefined;
}

/** What a store found for a caller that is to rely on the record. */
export interface FoundForReliance extends EffectUndoFacts {
  /** Its expiry came while it was marked: the request and the result are gone. */
  readonly isCleared: boolean;
}

/** How a step visit is named as the one whose undo asks: a digest of its idempotency key, of one length whatever the ids are. */
export const undoerOf = (stepKey: string): string =>
  createHash("sha256").update(stepKey).digest("hex");

/** How many executions a record names. */
export const RELIANTS_MAX = 10;

/** The visit alone, of a step that says more. */
export const visitOf = ({ nodeId, visitNumber, itemIndex }: VisitOfStep): VisitOfStep => ({
  nodeId,
  visitNumber,
  ...(itemIndex === undefined ? {} : { itemIndex }),
});

/** The execution whose step made `key`, as the one that relies on what it is given. */
export const reliantOf = (key: EffectKey): ReliantVisit => ({
  executionId: key.origin?.executionId ?? key.leaseExecutionId,
  rootExecutionId: cancelTreeOf(key).rootExecutionId,
  visit: visitOf(key.origin ?? { nodeId: "", visitNumber: 0 }),
});

/** Only an effect under a business key is ever given to another execution: a step's own key has no mark. */
export function assertBusinessKeyed(key: EffectKey): void {
  if (key.businessKey === undefined)
    throw unissuedKey(`"${key.name}" has no business key: nobody else is given its effect`);
}

/** One visit. A record that does not name the item (a version up to 0.1.3 wrote it) is taken for the visit's own. */
export const isSameVisit = (one: VisitOfStep, other: VisitOfStep): boolean =>
  one.nodeId === other.nodeId &&
  one.visitNumber === other.visitNumber &&
  (one.itemIndex ?? other.itemIndex) === (other.itemIndex ?? one.itemIndex);

/** The visit `made`, when it is another one than the visit `key` is of; none when it is the same, or nobody can say. */
export const otherVisitOf = (
  key: Pick<EffectKey, "origin">,
  made: VisitOfStep | undefined,
): VisitOfStep | undefined =>
  made === undefined || key.origin === undefined || isSameVisit(made, key.origin)
    ? undefined
    : visitOf(made);

/** The visits of the maker's own execution that keep an undo from running. */
function blockingVisitsOf(
  // Stryker disable next-line ArrayDeclaration: equivalent — a bare string has no nodeId or visitNumber, so isSameVisit never matches a visit
  { isWholeRoot, isWholeExecution, fallenVisits = [] }: UndoMarkRequest,
  { visits = [], unlistedVisits }: ReliedBy,
): Pick<ReliedBy, "visits" | "unlistedVisits"> {
  if (isWholeRoot === true || isWholeExecution === true) return {};
  const standing = visits.filter((visit) => !fallenVisits.some((one) => isSameVisit(one, visit)));
  return {
    ...(standing.length === 0 ? {} : { visits: standing }),
    ...(unlistedVisits === undefined ? {} : { unlistedVisits }),
  };
}

/** Those who keep an undo of `key` from running. */
function blockingOf(
  key: EffectKey,
  request: UndoMarkRequest,
  reliedBy: ReliedBy | undefined,
): ReliedBy | undefined {
  if (reliedBy === undefined) return undefined;
  const { rootExecutionId } = cancelTreeOf(key);
  const { executionId } = reliantOf(key);
  const executions = reliedBy.executions.filter(
    (one) =>
      one.executionId !== executionId &&
      (request.isWholeRoot !== true || one.rootExecutionId !== rootExecutionId),
  );
  const { unlistedReliances } = reliedBy;
  const more = {
    ...(unlistedReliances === undefined ? {} : { unlistedReliances }),
    ...blockingVisitsOf(request, reliedBy),
  };
  return executions.length === 0 && Object.keys(more).length === 0
    ? undefined
    : { executions, ...more };
}

/** What a mark asked for on `found` answers, and the facts to write; none: nothing to write. */
export function undoMarkOn(
  key: EffectKey,
  request: UndoMarkRequest,
  found: FoundForUndo,
): { readonly answer: UndoMarkAnswer; readonly facts?: EffectUndoFacts } {
  // the owner first: a pending attempt of another execution is that one's
  if (request.maker !== undefined && request.maker !== found.maker)
    return { answer: { mark: UndoMark.OtherOwner } };
  if (found.isPending === true) return { answer: { mark: UndoMark.Pending } };
  const { undoState: known, undoBegunBy } = found;
  // one effect is undone once: by the step that asked first
  if (known !== undefined && undoBegunBy !== request.by)
    return { answer: { mark: UndoMark.AlreadyBegun, begunBy: undoBegunBy } };
  // begun by an earlier try, before a crash: never back
  if (known === EffectUndoState.Begun) return { answer: { mark: UndoMark.Marked } };
  const reliedBy = blockingOf(key, request, found.reliedBy);
  if (reliedBy !== undefined)
    return {
      answer: { mark: UndoMark.ReliedOn, reliedBy },
      facts: { undoState: EffectUndoState.Refused, undoBegunBy: request.by },
    };
  const undoState = request.isHeld === true ? EffectUndoState.Refused : EffectUndoState.Begun;
  return { answer: { mark: UndoMark.Marked }, facts: { undoState, undoBegunBy: request.by } };
}

/** The list with `reliant` in it, or counted when it is full: a key replayed by thousands is no growing row. */
function listedWith(
  { executionId, rootExecutionId }: Reliant,
  reliedBy: ReliedBy = { executions: [] },
): ReliedBy {
  const { executions, unlistedReliances = 0 } = reliedBy;
  return executions.length < RELIANTS_MAX
    ? { ...reliedBy, executions: [...executions, { executionId, rootExecutionId }] }
    : { ...reliedBy, unlistedReliances: unlistedReliances + 1 };
}

/** The same for a visit of the execution that made the effect. */
function visitListedWith(visit: VisitOfStep, reliedBy: ReliedBy = { executions: [] }): ReliedBy {
  const { visits = [], unlistedVisits = 0 } = reliedBy;
  return visits.length < RELIANTS_MAX
    ? { ...reliedBy, visits: [...visits, visit] }
    : { ...reliedBy, unlistedVisits: unlistedVisits + 1 };
}

/** Whether the list names the one that asks: its visit in the maker's own execution, its execution in any other. */
const isListed = (
  { executionId, visit }: ReliantVisit,
  reliedBy: ReliedBy | undefined,
  isOwnExecution: true | undefined,
): boolean =>
  isOwnExecution === true
    ? reliedBy?.visits?.some((one) => isSameVisit(one, visit)) === true
    : reliedBy?.executions.some((one) => one.executionId === executionId) === true;

/**
 * Whether `reliant` may be given the effect `found`, and the list to write; none: nothing to write. Another execution the list names
 * already is given it again also while a person decides: it stands on it.
 */
export function relianceOn(
  reliant: ReliantVisit,
  { undoState, reliedBy, isCleared }: FoundForReliance,
  { isOwnExecution }: RelianceRequest,
): { readonly isGiven: boolean; readonly reliedBy?: ReliedBy } {
  if (undoState === EffectUndoState.Begun || isCleared) return { isGiven: false };
  // the maker's own execution gets nothing again once an undo was asked for, whoever of it is listed: its reads are refused too
  if (isOwnExecution === true && undoState !== undefined) return { isGiven: false };
  if (isListed(reliant, reliedBy, isOwnExecution)) return { isGiven: true };
  if (undoState !== undefined) return { isGiven: false };
  const listed =
    isOwnExecution === true
      ? visitListedWith(reliant.visit, reliedBy)
      : listedWith(reliant, reliedBy);
  return { isGiven: true, reliedBy: listed };
}

/**
 * Refuses a read that only `relyOn` may answer otherwise (#1621): a record marked for its undo is given to no caller of the
 * execution that made it, and to nobody once the undo began. `makerId`: the execution that made it, when it is known.
 */
export function assertNotUndone(
  key: Pick<EffectKey, "name" | "businessKeyHash" | "origin">,
  undoState: EffectUndoState | undefined,
  makerId: string | undefined,
): void {
  if (undoState === undefined) return;
  const isOwn = makerId !== undefined && makerId === key.origin?.executionId;
  if (undoState === EffectUndoState.Begun || isOwn)
    throw effectUndone({ effect: key.name, businessKeyHash: key.businessKeyHash });
}
