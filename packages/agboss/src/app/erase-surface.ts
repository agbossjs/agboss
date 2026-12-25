import type { ActorKeyring } from "../infrastructure/actor-keys.js";
import type { Clock } from "../infrastructure/clock.js";
import { DataKind, dataMapOf, ErasureAction } from "../infrastructure/data-map.js";
import {
  ErasureStatus,
  isAnonymisable,
  isErasable,
  isReaching,
  type AnonymisableStore,
  type ErasableStore,
  type ErasureJob,
} from "../infrastructure/execution-erasure.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { DurableExecutionStatus, type ExecutionControl } from "./execution-control.js";
import { isRecord } from "./erase-json.js";
import type { Progress } from "./erase-report.js";
import { ErasureError, type TreeSources } from "./erase-scope.js";
import { targetOf } from "./store-call-bound.js";
import type { RagTarget } from "./erase-rags.js";

/** What `app.eraseData` reads and writes (#1471, ADR-0037), and the pieces every phase shares. */

/** What the engine reads and writes. */
export interface EraseSurface {
  readonly leases: ExecutionLeaseRepository;
  /** The stores that hold rows, by the infrastructure's name for them. */
  readonly stores: Readonly<Record<string, object>>;
  readonly control: ExecutionControl | undefined;
  /**
   * `false` on an `Ingress` instance (#1614): it opens the request — which blocks new work from that moment on — and answers
   * `Running`, never taking the runner lease; a worker's recovery sweep takes the job and runs both phases.
   */
  readonly runsJobs?: boolean | undefined;
  /** The application's knowledge bases (`@Rag`): erased by their scope (#1471). */
  readonly rags?: readonly RagTarget[] | undefined;
  readonly clock: Pick<Clock, "now" | "monotonicNow" | "sleep">;
  /** Told of the end of a tree that failed after the request went on without it (#1863): the recovery sweep's, for the log. */
  readonly onLateFailure?: ((text: string) => void) | undefined;
  readonly newJobId: () => string;
  /** The key an actor's anonymisation works under (#1471); none: an actor request fails closed. */
  readonly keyring?: ActorKeyring | undefined;
  /** Moves an open pause to one assignee (`app.reassignPause`): what `reassignOpenPausesTo` calls. */
  readonly reassign?:
    ((tenantId: string, pauseId: string, assignee: string) => Promise<void>) | undefined;
}

export const RUNNER_LEASE: Milliseconds = seconds(60);
/** The runner lease given back with a save: the request is anybody's to take again at once. */
export const RELEASED: Milliseconds = seconds(0);

/** The job's runner lease, taken by this instance: `undefined` when another holds it — and always on an instance that runs no jobs (an `Ingress`, #1614). */
export const claimedJob = (
  surface: EraseSurface,
  jobId: string,
): Promise<ErasureJob | undefined> =>
  surface.runsJobs === false
    ? Promise.resolve(undefined)
    : surface.leases.claimErasure(jobId, RUNNER_LEASE);
export const DEFAULT_DRAIN: Milliseconds = seconds(30);
export const POLL: Milliseconds = seconds(1);
export const TERMINAL = new Set<DurableExecutionStatus>([
  DurableExecutionStatus.NotStarted,
  DurableExecutionStatus.Finished,
  DurableExecutionStatus.Failed,
  DurableExecutionStatus.Cancelled,
  DurableExecutionStatus.Stopped,
]);

/** The stores a request erases through; one that must erase and cannot fails the request before anything changes. */
export function erasablesOf(surface: EraseSurface): readonly (readonly [string, ErasableStore])[] {
  const found: (readonly [string, ErasableStore])[] = [];
  for (const [name, store] of Object.entries(surface.stores)) {
    const target = targetOf(store);
    if (isErasable(target)) {
      found.push([name, target]);
      continue;
    }
    const map = dataMapOf(target.constructor);
    const acts = Object.values(map?.collections ?? {}).some(
      (c) => c.erasure !== ErasureAction.Keep,
    );
    if (acts)
      throw new ErasureError(
        `the ${name} store (${target.constructor.name}) holds personal data and cannot erase it: it has no eraseData`,
      );
  }
  return found;
}

/** What a store says it did. One that says nothing (an adapter that forgot its `return`) may have done nothing (#1400). */
export function answeredBy<T extends object>(
  name: string,
  method: string,
  answer: T | undefined,
): T {
  if (isRecord(answer)) return answer;
  throw new ErasureError(
    `the ${name} store did not say what it did: its ${method} must return the counts of its rows`,
  );
}

/** The stand-in for a surface with no record store: it tells no runs. */
const NO_RECORDS = {};

/** The trees' sources: the fence rows of the lease store, and the record store when it tells which runs a scope reaches. */
export function sourcesOf(surface: EraseSurface): TreeSources {
  const records = surface.stores.records;
  const target = targetOf(records ?? NO_RECORDS);
  return { leases: surface.leases, reach: isReaching(target) ? target : undefined };
}

/** The progress kept and the request given back; `false` when its runner's lease was over: nothing is written then. */
export const givenBack = (
  surface: EraseSurface,
  job: ErasureJob,
  { status, progress }: { readonly status: ErasureStatus; readonly progress: Progress },
): Promise<boolean> =>
  surface.leases.saveErasureState(job, { status, state: JSON.stringify(progress) }, RELEASED);

export async function save(
  surface: EraseSurface,
  job: ErasureJob,
  status: ErasureStatus,
  progress: Progress,
  lease: Milliseconds = RUNNER_LEASE,
): Promise<void> {
  const saved = await surface.leases.saveErasureState(
    job,
    { status, state: JSON.stringify(progress) },
    lease,
  );
  if (!saved)
    throw new ErasureError("another instance took this erasure over: call it again for its report");
}

/**
 * The stores an actor request anonymises through. A store that names actors (an `actorColumns` of its data map) and cannot
 * anonymise them fails the request before anything changes — never a silent partial anonymisation.
 */
export function anonymisablesOf(
  surface: EraseSurface,
): readonly (readonly [string, AnonymisableStore])[] {
  const found: (readonly [string, AnonymisableStore])[] = [];
  for (const [name, store] of Object.entries(surface.stores)) {
    const target = targetOf(store);
    if (isAnonymisable(target)) {
      found.push([name, target]);
      continue;
    }
    const map = dataMapOf(target.constructor);
    // a collection with an Identity column names actors even when it declares no `actorColumns`: never skipped
    const names = Object.values(map?.collections ?? {}).some(
      (c) =>
        (c.actorColumns ?? []).length > 0 || Object.values(c.columns).includes(DataKind.Identity),
    );
    if (names)
      throw new ErasureError(
        `the ${name} store (${target.constructor.name}) names actors and cannot anonymise them: it has no anonymiseActor`,
      );
  }
  return found;
}
