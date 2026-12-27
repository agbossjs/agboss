import {
  ErasureKind,
  ErasureStatus,
  scopeHas,
  type ErasureJob,
  type ErasureScope,
  type ScopedTree,
} from "../infrastructure/execution-erasure.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { progressOf, type Progress } from "./erase-report.js";
import {
  ErasureAbandonNotKeptError,
  abandonAdded,
  isAbandonAdded,
  optionsText,
} from "./erase-options.js";
import { treesOf } from "./erase-scope.js";
import { save, sourcesOf, type EraseSurface } from "./erase-surface.js";
import type { EraseOptions, ForkErasure } from "./erase-types.js";

/**
 * The live forks an erasure follows (#1621): a fork holds a copy of its source's data, and its later turns were made from it, so
 * the whole thread of each fork goes with the source, over forks of forks, whoever owns it. Each such thread is an erasure
 * request of its own — its block, its drain, its report — which the source's request opens once its own undos have drained and
 * then waits for. It waits for their data to be gone, not for their requests to end: two threads that are forks of each other
 * would otherwise wait for ever.
 */

const PAGE = 500;

/** What a scope's forks are: their threads, and the ones that never had a thread. */
interface ReachedForks {
  readonly threads: readonly string[];
  /** Claimed and never started: no store holds anything of them, and their mark refuses a late start. */
  readonly bare: readonly ExecutionTree[];
}

type ThreadScope = Extract<ErasureScope, { kind: ErasureKind.Thread }>;

const threadScope = (tenantId: string, threadId: string): ThreadScope => ({
  kind: ErasureKind.Thread,
  tenantId,
  threadId,
});

async function* forksOfTree(
  surface: EraseSurface,
  source: ExecutionTree,
): AsyncGenerator<ScopedTree> {
  let after: string | undefined;
  do {
    const page = await surface.leases.forksOf(source, { after, limit: PAGE });
    yield* page.items;
    after = page.next;
  } while (after !== undefined);
}

/** A walk over the forks of a scope, breadth first: each thread and each tree once, so a cycle ends. */
class ForkWalk {
  readonly #threads = new Set<string>();
  readonly #bare = new Map<string, ExecutionTree>();
  readonly #scopes: ErasureScope[];

  constructor(
    private readonly surface: EraseSurface,
    private readonly scope: ErasureScope,
  ) {
    this.#scopes = [scope];
  }

  async reached(): Promise<ReachedForks> {
    // the list grows as threads are met
    for (const scope of this.#scopes)
      for await (const page of treesOf(sourcesOf(this.surface), scope))
        for (const tree of page) await this.#followed(tree);
    return { threads: [...this.#threads], bare: [...this.#bare.values()] };
  }

  async #followed(source: ExecutionTree): Promise<void> {
    const sources = [source];
    for (const at of sources)
      for await (const fork of forksOfTree(this.surface, at))
        if (this.#isBareAndNew(fork)) sources.push(fork);
  }

  /** The fork taken note of; `true` for one with no thread to walk, whose own forks are then asked for at once. */
  #isBareAndNew(fork: ScopedTree): boolean {
    const { tenantId, rootExecutionId, ownerId, threadId } = fork;
    const keys = {
      tenantId,
      // Stryker disable next-line ConditionalExpression: equivalent: scopeHas checks non-empty string ownerId so omitted and undefined both evaluate to false
      ...(ownerId === undefined ? {} : { ownerId }),
      // Stryker disable next-line ConditionalExpression: equivalent: scopeHas checks non-empty string threadId so omitted and undefined both evaluate to false
      ...(threadId === undefined ? {} : { threadId }),
    };
    // a tree of the request's own selector: walked, and erased, as such
    if (scopeHas(this.scope, keys)) return false;
    if (threadId === undefined) {
      if (this.#bare.has(rootExecutionId)) return false;
      this.#bare.set(rootExecutionId, { tenantId, rootExecutionId });
      return true;
    }
    if (!this.#threads.has(threadId)) {
      this.#threads.add(threadId);
      this.#scopes.push(threadScope(tenantId, threadId));
    }
    return false;
  }
}

/** The forks a scope reaches; none for a tenant, whose selector reaches every one itself. */
export const forksReached = (surface: EraseSurface, scope: ErasureScope): Promise<ReachedForks> =>
  scope.kind === ErasureKind.Tenant
    ? Promise.resolve({ threads: [], bare: [] })
    : new ForkWalk(surface, scope).reached();

/** The forks a request would take, named before it takes any. */
export const namedForks = async (
  surface: EraseSurface,
  scope: ErasureScope,
): Promise<readonly ForkErasure[]> =>
  (await forksReached(surface, scope)).threads.map((threadId) => ({ threadId, isErased: false }));

/** Whether the request erased its own selector's data: it is over, or it only waits for its forks. */
const isOwnErased = (job: ErasureJob): boolean =>
  job.status === ErasureStatus.Completed ||
  // Stryker disable next-line ConditionalExpression: equivalent: isOwnErased is only written on Erasing jobs and Completed short-circuits above
  (job.status === ErasureStatus.Erasing && progressOf(job.state).isOwnErased === true);

/** Each fork as its request now stands. */
export async function lookedForks(
  surface: EraseSurface,
  forks: readonly ForkErasure[],
): Promise<readonly ForkErasure[]> {
  const looked: ForkErasure[] = [];
  for (const fork of forks) {
    const job =
      fork.jobId === undefined ? undefined : await surface.leases.erasureJobOf(fork.jobId);
    looked.push({ ...fork, isErased: job !== undefined && isOwnErased(job) });
  }
  return looked;
}

/**
 * The latest wall-clock mark time among forks whose own erasure is still in its lease wait (`Erasing`): a source waits for
 * every fork's own lease wait without waiting for `Completed`, so a cycle of forks still ends without deadlocking.
 */
export async function latestForkMarkedAt(
  surface: EraseSurface,
  forks: readonly ForkErasure[],
): Promise<number | undefined> {
  let latest: number | undefined;
  for (const fork of forks) {
    if (fork.jobId === undefined) continue;
    const job = await surface.leases.erasureJobOf(fork.jobId);
    if (job?.status !== ErasureStatus.Erasing) continue;
    const { markedAt } = progressOf(job.state);
    // Stryker disable next-line EqualityOperator: equivalent: reassigning latest = markedAt when equal leaves latest unchanged
    if (markedAt !== undefined && (latest === undefined || markedAt > latest)) latest = markedAt;
  }
  return latest;
}

/** The fork's request: the one this request opened, unless it was called off meanwhile. */
async function requestOf(
  surface: EraseSurface,
  scope: ThreadScope,
  at: { readonly options: EraseOptions; readonly known: string | undefined },
): Promise<ErasureJob> {
  if (at.known !== undefined) {
    const job = await surface.leases.erasureJobOf(at.known);
    if (job !== undefined && job.status !== ErasureStatus.Cancelled) return job;
  }
  const options = optionsText(at.options);
  return surface.leases.openErasure({ jobId: surface.newJobId(), selector: scope, options });
}

/**
 * The `abandonUndo` of the source's request kept with the fork's that was open without it: whoever runs that one goes by it. One
 * that another instance runs just now stays as it is: every run of the source's request asks again.
 */
async function abandonFollowed(
  surface: EraseSurface,
  fork: ErasureJob,
  options: EraseOptions,
): Promise<void> {
  if (!isAbandonAdded(fork, options)) return;
  try {
    await abandonAdded(surface, fork, options);
  } catch (error) {
    if (!(error instanceof ErasureAbandonNotKeptError)) throw error;
  }
}

/**
 * A request for the thread of every fork, opened with the options the source's is run with. No fork of a tree can be claimed once its
 * keys are blocked, so the forks are read again after each round of new blocks, until a round finds no thread it has not
 * blocked: a fork made of a fork in between is then among them.
 */
export async function openedForks(
  surface: EraseSurface,
  job: ErasureJob,
  at: {
    readonly scope: ErasureScope;
    readonly options: EraseOptions;
    readonly progress: Progress;
  },
): Promise<Progress> {
  const { scope, options } = at;
  const { tenantId } = scope;
  // Stryker disable next-line ArrayDeclaration: equivalent: Map is only queried by string threadId so a string element with undefined threadId never matches
  const before = new Map((at.progress.forks ?? []).map((fork) => [fork.threadId, fork.jobId]));
  const opened = new Map<string, string>();
  let progress = at.progress;
  for (;;) {
    const { threads, bare } = await forksReached(surface, scope);
    for (const tree of bare) await surface.leases.markErased(tree);
    const fresh = threads.filter((threadId) => !opened.has(threadId));
    if (fresh.length === 0) return progress;
    for (const threadId of fresh) {
      const asked = { options, known: before.get(threadId) };
      const request = await requestOf(surface, threadScope(tenantId, threadId), asked);
      await abandonFollowed(surface, request, options);
      opened.set(threadId, request.jobId);
    }
    const forks = [...opened].map(([threadId, jobId]) => ({ threadId, jobId, isErased: false }));
    progress = { ...progress, forks };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
}
