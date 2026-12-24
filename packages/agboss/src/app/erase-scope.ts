import { AGBossError } from "../core/errors.js";
import {
  ErasureKind,
  type ErasureReach,
  type ErasureScope,
  type ScopedTree,
} from "../infrastructure/execution-erasure.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type {
  ActorSelection,
  EraseOptions,
  EraseSelection,
  ProvenanceSink,
} from "./erase-types.js";

/** The scope of an erasure request, and the trees and keys it reaches (#1471, ADR-0037). */

export class ErasureError extends AGBossError {
  static override readonly code: string = "erasure.refused";
}

/** `cancelErasure` of a request past phase 1 (its `Erasing` began or it completed): the irreversible mark is set, nothing is called off. */
export class ErasureCannotCancelError extends ErasureError {
  static override readonly code: string = "erasure.cannot-cancel";
}

/** An erasure request id nobody opened (`cancelErasure`, `erasureStatus`). */
export class ErasureUnknownJobError extends ErasureError {
  static override readonly code: string = "erasure.unknown-job";
}

/** An actor request on an instance with no key to anonymise under (#1471): neither `anonymisationSecret` nor `piiSecret`. */
export class ErasureNoKeyError extends ErasureError {
  static override readonly code: string = "erasure.no-anonymisation-key";
}

/**
 * An actor is the one assignee of open pauses, which nobody else could answer once it is a pseudonym: the request
 * is refused before anything changes, with the pauses' ids (`pauseIds`: what `app.reassignPause` takes). Never in the
 * message. Give `reassignOpenPausesTo`, or reassign them first.
 */
export class ErasureBlockedByPausesError extends ErasureError {
  static override readonly code: string = "erasure.blocked-by-open-pauses";

  constructor(readonly pauseIds: readonly string[]) {
    super(
      `${String(pauseIds.length)} open ${pauseIds.length === 1 ? "pause names" : "pauses name"} this actor as the one assignee: reassign them (app.reassignPause) or pass reassignOpenPausesTo — nothing was changed`,
    );
  }
}

/** Where an erasure failed at a tree, which decides what an operator can do about it. */
export enum ErasureStep {
  /** Phase 1: a cancel or a read of its state failed until the drain's end. `abandonUndo` goes on without its undo. */
  Cancel = "cancel",
  /** Phase 2: its `erased_at` could not be set. Nothing goes past it: no store erases before every tree is marked. */
  Mark = "mark",
}

/**
 * Trees of the selector that could not be cancelled, read or marked: the request (`jobId`) is not finished and its block
 * stays, while every other tree had its turn. `executionIds` names all of them, the message the first ones; `cause` is what
 * the first failed on. Asked again, at once or by the recovery sweep, it tries them again; `step` says whether
 * `abandonUndo` goes past them.
 */
export class ErasureTreesFailedError extends ErasureError {
  static override readonly code: string = "erasure.trees-failed";
  readonly executionIds: readonly string[];
  /** The ones its message names. */
  readonly shownIds: readonly string[];
  readonly jobId: string;
  readonly step: ErasureStep;

  constructor(
    failed: ReadonlyMap<string, unknown>,
    at: { readonly jobId: string; readonly step: ErasureStep },
  ) {
    const executionIds = [...failed.keys()];
    const [cause] = failed.values();
    const shownIds = executionIds.slice(0, SHOWN);
    const shown = shownIds.join(", ");
    super(
      `${String(failed.size)} execution(s) of request ${at.jobId} failed (${shown}${failed.size > SHOWN ? ", …" : ""}): it is not finished and its block stays — ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.executionIds = executionIds;
    this.shownIds = shownIds;
    this.jobId = at.jobId;
    this.step = at.step;
  }
}

/** What failed at a tree, by its root: one tree never keeps the others from their turn, and none is left unsaid. */
export type TreeFailures = Map<string, unknown>;

/** How many ids a message names. */
const SHOWN = 10;

export const SAMPLE = 100;
const PAGE = 500;

/**
 * An erasure cannot be undone, so nothing of its request is passed over: a selection names one of an owner, a thread and an
 * actor (none: the tenant), and an option only an actor request reads is refused of any other.
 */
export function assertOneSelector(selection: EraseSelection, options: EraseOptions): void {
  const { ownerId, threadId, actorId }: Partial<Record<string, unknown>> = { ...selection };
  if ([ownerId, threadId, actorId].filter((key) => key !== undefined).length > 1)
    throw new ErasureError(
      "erase an owner, a thread or an actor, one of them: they are three selectors",
    );
  if (actorId !== undefined) return;
  if (options.anonymiseOrgId === true || options.reassignOpenPausesTo !== undefined)
    throw new ErasureError(
      "anonymiseOrgId and reassignOpenPausesTo are an actor request's: name an actorId",
    );
}

/** The scope a selection names (`tenantId` defaults to `"default"`); a key that is no text is refused. */
export function scopeOf(selection: Exclude<EraseSelection, ActorSelection>): ErasureScope {
  const tenantId = selection.tenantId ?? "default";
  const { ownerId, threadId }: { ownerId?: string; threadId?: string } = selection;
  for (const [name, value] of Object.entries({ tenantId, ownerId, threadId }))
    if (value !== undefined && (typeof value !== "string" || value === ""))
      throw new ErasureError(`${name} is a non-empty text`);
  if (ownerId !== undefined) return { kind: ErasureKind.Owner, tenantId, ownerId };
  if (threadId !== undefined) return { kind: ErasureKind.Thread, tenantId, threadId };
  return { kind: ErasureKind.Tenant, tenantId };
}

export const selectorText = (scope: ErasureScope): string =>
  scope.kind === ErasureKind.Owner
    ? `--tenant ${scope.tenantId} --owner ${scope.ownerId}`
    : scope.kind === ErasureKind.Thread
      ? `--tenant ${scope.tenantId} --thread ${scope.threadId}`
      : `--tenant ${scope.tenantId}`;

/** What the trees of a scope are read from: the lease store's fence rows, and the record store's tables when it tells. */
export interface TreeSources {
  readonly leases: ExecutionLeaseRepository;
  readonly reach?: ErasureReach | undefined;
}

/**
 * Every tree of the scope, a page at a time: those whose fence row carries the scope's key, then — for an
 * owner or a thread — the runs the record store ties to it whose fence row does not (a claim made before the
 * owner or thread was known): they are trees of the scope all the same, with the keys the records name.
 */
export async function* treesOf(
  sources: TreeSources,
  scope: ErasureScope,
): AsyncGenerator<readonly ScopedTree[]> {
  const seen = new Set<string>();
  let after: string | undefined;
  do {
    const page = await sources.leases.treesOfScope(scope, { after, limit: PAGE });
    for (const tree of page.items) seen.add(tree.rootExecutionId);
    yield page.items;
    after = page.next;
  } while (after !== undefined);
  if (scope.kind === ErasureKind.Tenant || sources.reach === undefined) return;
  let from: string | undefined;
  do {
    const page = await sources.reach.reachOfScope(scope, { after: from, limit: PAGE });
    const found: ScopedTree[] = page.items.flatMap((run) =>
      seen.has(run.runId)
        ? []
        : [
            {
              tenantId: scope.tenantId,
              rootExecutionId: run.runId,
              threadId: run.threadId,
              ...(run.ownerId === undefined ? {} : { ownerId: run.ownerId }),
              isCancelRequested: false,
              isErased: false,
            },
          ],
    );
    if (found.length > 0) yield found;
    from = page.next;
  } while (from !== undefined);
}

/** The roots and threads of the scope's trees, paged from the fence rows (every tree's row carries its keys once it is erased). */
export async function keysOf(
  sources: TreeSources,
  scope: ErasureScope,
): Promise<{ readonly roots: string[]; readonly threads: string[] }> {
  const roots: string[] = [];
  const threads = new Set<string>(scope.kind === ErasureKind.Thread ? [scope.threadId] : []);
  for await (const page of treesOf(sources, scope))
    for (const tree of page) {
      roots.push(tree.rootExecutionId);
      if (tree.threadId !== undefined) threads.add(tree.threadId);
    }
  return { roots, threads: [...threads] };
}

export interface Census {
  total: number;
  /** Trees of the tenant that carry no key the selector could name and that no record ties to it. */
  notSelected: number;
  readonly executions: string[];
  readonly threads: Set<string>;
}

/** How many trees of the tenant the selector cannot name: no key of its kind on their fence row, and no record ties them to it. */
async function notSelectedOf(
  sources: TreeSources,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
  reached: ReadonlySet<string>,
): Promise<number> {
  let count = 0;
  const everyone: ErasureScope = { kind: ErasureKind.Tenant, tenantId: scope.tenantId };
  for await (const page of treesOf(sources, everyone))
    for (const tree of page) {
      const key = scope.kind === ErasureKind.Owner ? tree.ownerId : tree.threadId;
      if (key === undefined && !reached.has(tree.rootExecutionId)) count += 1;
    }
  return count;
}

export async function census(
  sources: TreeSources,
  scope: ErasureScope,
  sink?: ProvenanceSink,
): Promise<Census> {
  const found: Census = { total: 0, notSelected: 0, executions: [], threads: new Set() };
  const reached = new Set<string>();
  for await (const page of treesOf(sources, scope))
    for (const tree of page) {
      found.total += 1;
      reached.add(tree.rootExecutionId);
      if (found.executions.length < SAMPLE) found.executions.push(tree.rootExecutionId);
      await sink?.({ kind: "execution", tenantId: tree.tenantId, id: tree.rootExecutionId });
      if (tree.threadId !== undefined && !found.threads.has(tree.threadId)) {
        found.threads.add(tree.threadId);
        await sink?.({ kind: "thread", tenantId: tree.tenantId, id: tree.threadId });
      }
    }
  if (scope.kind !== ErasureKind.Tenant)
    found.notSelected = await notSelectedOf(sources, scope, reached);
  return found;
}
