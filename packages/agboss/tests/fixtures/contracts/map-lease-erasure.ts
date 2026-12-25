/**
 * The erasure side of the map lease store (#1471, #1529, #1597), as a store author outside the core writes it: the
 * jobs and their blocks, the keys a tree's fence row keeps, the erased trees. Only what the lease contract checks —
 * an erasure's block refuses a steer, an erased tree refuses it for good, `markErased` takes the pending directive;
 * the runner's claim and state are the erasure contract's, which this store does not run.
 */
import {
  ErasureInProgressError,
  ErasureKind,
  ErasureStatus,
  ExecutionError,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ErasureSelector,
  type ExecutionTree,
  ForkSourceGoneError,
  type ForkOrigin,
  type ScopedTreePage,
  type SteerRecording,
  type TreeKeys,
} from "../../../src/index.js";

/** The owner and thread a tree's fence row keeps. */
type RowKeys = Pick<TreeKeys, "ownerId" | "threadId">;

/** The erasure rows of a `LeaseTable`. */
export class ErasureRows {
  /** The jobs by id: an unfinished one holds its block. */
  readonly jobs = new Map<string, ErasureJob>();
  /** The keys each tree's row keeps, by tree key (set once, never replaced). */
  readonly keys = new Map<string, RowKeys & { readonly tree: ExecutionTree }>();
  /** The source of each live fork (#1621), by the fork's tree key. */
  readonly sources = new Map<string, string>();
  /** The trees marked erased (phase 2), by tree key. */
  readonly erased = new Set<string>();
}

/** Whether `selector` reaches a tree of `tenantId` keyed by `keys`. */
function reaches(selector: ErasureSelector, tenantId: string, keys: RowKeys): boolean {
  if (selector.tenantId !== tenantId) return false;
  switch (selector.kind) {
    case ErasureKind.Tenant:
      return true;
    case ErasureKind.Owner:
      return keys.ownerId === selector.ownerId;
    case ErasureKind.Thread:
      return keys.threadId === selector.threadId;
    default:
      return false;
  }
}

const isBlocking = (job: ErasureJob): boolean =>
  job.status === ErasureStatus.Blocked || job.status === ErasureStatus.Erasing;

/** Whether an unfinished erasure blocks a tree of `tenantId` keyed by `keys`. */
const isBlocked = (rows: ErasureRows, tenantId: string, keys: RowKeys): boolean =>
  [...rows.jobs.values()].some((job) => isBlocking(job) && reaches(job.selector, tenantId, keys));

/**
 * The erasure's checks of a steer, before anything is written: erased for good, else blocked by the keys the steer
 * names or the row keeps. Keeps the steer's keys on a row that has none.
 */
export function steerErasureChecked(
  rows: ErasureRows,
  key: string,
  tree: ExecutionTree,
  recording: SteerRecording,
): void {
  const { tenantId, rootExecutionId } = tree;
  if (rows.erased.has(key))
    throw new ExecutionError.Erased({
      scopeKey: "steer",
      tenantId,
      leaseExecutionId: rootExecutionId,
      rootExecutionId,
      token: 0,
      effect: "recordSteer",
    });
  const given = { ownerId: recording.ownerId, threadId: recording.transition.threadId };
  const kept = rows.keys.get(key);
  const isRefused =
    isBlocked(rows, tenantId, given) || (kept !== undefined && isBlocked(rows, tenantId, kept));
  if (isRefused) throw new ErasureInProgressError();
}

/** Keeps `keys` as the row's own when it has none yet: a row's keys are never replaced. */
export function keptKeys(rows: ErasureRows, key: string, tree: ExecutionTree, keys: RowKeys): void {
  const kept = rows.keys.get(key);
  rows.keys.set(key, {
    tree: { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId },
    ownerId: kept?.ownerId ?? keys.ownerId,
    threadId: kept?.threadId ?? keys.threadId,
  });
}

/** `openErasure`: the job, blocked; a request whose job is still unfinished gets that job. */
export function openedErasure(rows: ErasureRows, request: ErasureOpen, now: number): ErasureJob {
  const known = rows.jobs.get(request.jobId);
  if (known !== undefined) return known;
  const job: ErasureJob = {
    jobId: request.jobId,
    selector: request.selector,
    status: ErasureStatus.Blocked,
    options: request.options,
    state: "{}",
    createdAt: now,
    epoch: 0,
  };
  rows.jobs.set(job.jobId, job);
  return job;
}

/** `cancelErasure`: a blocked job is called off and its block released; a later one is refused. */
export function cancelledErasure(rows: ErasureRows, jobId: string): ErasureCancelOutcome {
  const job = rows.jobs.get(jobId);
  if (job === undefined) return { kind: "unknown" };
  if (job.status !== ErasureStatus.Blocked && job.status !== ErasureStatus.Cancelled)
    return { kind: "refused", status: job.status };
  const cancelled = { ...job, status: ErasureStatus.Cancelled };
  rows.jobs.set(jobId, cancelled);
  return { kind: "cancelled", job: cancelled };
}

/** The claim of a live fork (#1621): refused when its source is blocked, erased or unknown (`hasRoot`), else linked to it. */
export function linkedFork(
  rows: ErasureRows,
  fork: ExecutionTree & { readonly key: string },
  source: ForkOrigin & { readonly key: string; readonly isKnownRoot: boolean },
): void {
  const { tenantId } = fork;
  const { rootExecutionId } = source;
  if (!source.isKnownRoot) throw new ForkSourceGoneError();
  if (rows.erased.has(source.key))
    throw new ExecutionError.Erased({
      ...{ scopeKey: "claim", tenantId, leaseExecutionId: fork.rootExecutionId, rootExecutionId },
      ...{ token: 0, effect: "claimExecutionId" },
    });
  if (
    isBlocked(rows, tenantId, source) ||
    isBlocked(rows, tenantId, rows.keys.get(source.key) ?? {})
  )
    throw new ErasureInProgressError();
  keptKeys(rows, source.key, { tenantId, rootExecutionId }, source);
  keptKeys(rows, fork.key, fork, {});
  rows.sources.set(fork.key, rootExecutionId);
}

/** `treesOfScope`: the trees whose row keys the scope reaches, by root execution id. */
export const scopedTrees = (
  rows: ErasureRows,
  scope: ErasureScope,
  isCancelRequested: (key: string) => boolean,
  query: { readonly limit: number; readonly after?: string | undefined },
): ScopedTreePage =>
  pageOf(rows, (_key, kept) => reaches(scope, kept.tree.tenantId, kept), isCancelRequested, query);

/** `forksOf`: the live forks of a tree, by root execution id. */
export const forksOfTree = (
  rows: ErasureRows,
  source: ExecutionTree,
  isCancelRequested: (key: string) => boolean,
  query: { readonly limit: number; readonly after?: string | undefined },
): ScopedTreePage =>
  pageOf(
    rows,
    (key, kept) =>
      rows.sources.get(key) === source.rootExecutionId && kept.tree.tenantId === source.tenantId,
    isCancelRequested,
    query,
  );

function pageOf(
  rows: ErasureRows,
  isListed: (key: string, kept: RowKeys & { readonly tree: ExecutionTree }) => boolean,
  isCancelRequested: (key: string) => boolean,
  query: { readonly limit: number; readonly after?: string | undefined },
): ScopedTreePage {
  const items = [...rows.keys]
    .filter(([key, kept]) => isListed(key, kept))
    .filter(([, kept]) => query.after === undefined || kept.tree.rootExecutionId > query.after)
    .sort(([, a], [, b]) => (a.tree.rootExecutionId < b.tree.rootExecutionId ? -1 : 1))
    .map(([key, { tree, ownerId, threadId }]) => ({
      ...tree,
      ...(ownerId === undefined ? {} : { ownerId }),
      ...(threadId === undefined ? {} : { threadId }),
      isCancelRequested: isCancelRequested(key),
      isErased: rows.erased.has(key),
    }));
  const page = items.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page,
    ...(items.length > query.limit && last !== undefined ? { next: last.rootExecutionId } : {}),
  };
}

/** `markErased`: the tree erased for good, its pending directive gone in the same step; its keys kept. */
export function markedErased(
  rows: ErasureRows,
  steers: Map<string, unknown>,
  key: string,
  tree: ExecutionTree & RowKeys,
): boolean {
  keptKeys(rows, key, tree, tree);
  steers.delete(key);
  const was = rows.erased.has(key);
  rows.erased.add(key);
  return !was;
}
