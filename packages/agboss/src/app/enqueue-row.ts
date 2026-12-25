import { FileRepository } from "../infrastructure/file.repository.js";
import { mintedThreadIdsOf } from "../infrastructure/clock.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import { businessKeyDigestsUnder } from "../infrastructure/business-key-digest.js";
import { assertBusinessKey } from "../infrastructure/fenced-effect-key.js";
import { fingerprintsUnder } from "../infrastructure/fenced-effect-fingerprint.js";
import { secretKeyMissing } from "../infrastructure/idempotency-errors.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { openExecutionBudgets } from "../run/run-budgets.js";
import { ttlProblemOf } from "../storage/ttl-problem.js";
import { hours, Ttl } from "../units/index.js";
import type { CheckedEnqueue } from "./enqueue-checks.js";
import { claimedRootId, type RootId } from "./enqueue-id.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { EnqueueOptions } from "./enqueue-types.js";
import { storedQueuePayload, type RootQueuePayload } from "./root-queue-payload.js";
import type { ExecutionRequest } from "./run-events.js";

/** The retention of a business key's entry when the call names none. */
const DEFAULT_KEY_TTL = hours(24);

/** How many ids the generator is asked for before it is said to repeat. */
const THREAD_ID_TRIES = 8;

/** The business key's expiry: `null` for `Ttl.Forever`; a ttl that is none is a refused option. */
function keyExpiryOf(ttl: EnqueueOptions["idempotencyTtl"], now: Date): Date | null {
  if (ttl === Ttl.Forever) return null;
  const given = ttl ?? DEFAULT_KEY_TTL;
  const problem = ttlProblemOf(given, true);
  if (problem !== undefined)
    throw new ConfigError.Option({
      message: `app.enqueue: idempotencyTtl ${problem} — nothing was queued`,
    });
  return new Date(now.getTime() + given);
}

/** The business key's digests, and the fingerprints of what it is for, under the application's idempotency secret. */
function keyedBy(
  parts: EnqueueParts,
  call: EnqueueOptions,
  what: { readonly workflow: string; readonly start: string; readonly input: unknown },
): Partial<QueuedRootExecution> {
  const { idempotencyKey } = call;
  if (idempotencyKey === undefined) return {};
  assertBusinessKey({ name: "app.enqueue", businessKey: idempotencyKey });
  const keys = parts.deps.fingerprintKeys;
  if (keys === undefined) throw secretKeyMissing({ effect: "app.enqueue" });
  const digests = businessKeyDigestsUnder(keys, idempotencyKey);
  const fingerprints = fingerprintsUnder(keys, what);
  return {
    idempotencyKeyDigest: digests.businessKey,
    previousKeyDigest: digests.previousBusinessKey,
    fingerprint: fingerprints.fingerprint,
    previousFingerprint: fingerprints.previousFingerprint,
    idempotencyExpiresAt: keyExpiryOf(call.idempotencyTtl, parts.clock.now()),
  };
}

/** The thread of a new root: the caller's own id, or a minted one the tenant has no thread of. */
async function threadOfNewRoot(
  parts: EnqueueParts,
  call: EnqueueOptions,
  tenantId: string,
): Promise<string> {
  if (call.threadId !== undefined) return call.threadId;
  const { deps, idGenerator } = parts;
  for (let tries = 0; tries < THREAD_ID_TRIES; tries += 1) {
    const minted = idGenerator.newThreadId();
    // an id the tenant has a thread of is never another root's: the generator repeated itself, ask again
    if ((await deps.turns.threadOwner(deps.config.name, tenantId, minted)) === undefined)
      return minted;
  }
  throw mintedThreadIdsOf(idGenerator).exhausted(THREAD_ID_TRIES);
}

/** A root ready to be queued: its identity, its input as the queue keeps it, and its row. */
export interface OpenedRoot {
  readonly tenantId: string;
  readonly executionId: string;
  readonly threadId: string;
  readonly ownerId: string | undefined;
  readonly start: string;
  /** The validated input after its inline files were offloaded. */
  readonly input: unknown;
  /** Whether a transport reserved its id (an A2A task's): another call may be queueing this very root (#1609). */
  readonly isReserved: boolean;
  readonly row: QueuedRootExecution;
}

/** The plain JSON form of a value: what the fingerprint is of and what the queue keeps. */
const plainOf = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** What the queue keeps of the call. */
export const payloadOf = ({ input, contexts }: CheckedEnqueue): RootQueuePayload => ({
  input: plainOf(input),
  contexts,
});

/** The queue row of a root: its identity, the build that queues it, its payload — sealed when the application seals — and its business key. */
async function queuedRowOf(
  parts: EnqueueParts,
  checked: CheckedEnqueue,
  ids: { readonly executionId: string; readonly threadId: string },
  keyed: Partial<QueuedRootExecution>,
): Promise<QueuedRootExecution> {
  const { deps } = parts;
  const { tenantId, ownerId } = checked.access;
  const { executionId } = ids;
  const ref = parts.ownBuild?.ref;
  const { name: workflow } = deps.config;
  const target = await parts.experiments?.targetOf({ tenantId, workflow, ownerId, ...ids });
  const stored = await storedQueuePayload(
    deps.steering.seal,
    {
      ...{ tenantId, executionId, ownerId, threadId: ids.threadId },
      ...{ workflow: deps.config.name, start: checked.name },
    },
    payloadOf(checked),
    deps.steering.codec,
  );
  return {
    tenantId,
    ...ids,
    ownerId,
    workflow: deps.config.name,
    start: checked.name,
    status: ExecutionRecordStatus.Queued,
    payload: stored.text,
    payloadCodec: stored.codecId,
    tenantWeight: checked.contexts.tenant.weight,
    queuedAt: parts.clock.now(),
    buildId: ref?.buildId,
    snapshotHash: ref?.snapshotHash,
    buildSequence: ref?.buildSequence,
    ...target,
    ...keyed,
  };
}

/**
 * The id claimed for a root that was not queued is closed (#1689): nothing runs under it, so its fence row goes with the next sweep
 * past the horizon instead of staying for good. Never after a save that failed, however it failed: a store may report a lost answer as a plain error, and that
 * root may be there. Best effort — a row that stays is harmless.
 */
export const closedUnused = (
  parts: EnqueueParts,
  call: EnqueueOptions,
  { tenantId, executionId }: Pick<OpenedRoot, "tenantId" | "executionId">,
): Promise<void> => parts.closeUnused(call, { tenantId, executionId }).catch(() => undefined);

/**
 * The root's id claimed, its budgets checked, its inline files offloaded under the id, and its row built — nothing of it
 * queued yet. A refusal before the offload leaves no blob; the checks that come after it are none. Any refusal closes the id,
 * but one a transport reserved: another call may be queueing that root.
 */
export async function openedRoot(
  parts: EnqueueParts,
  call: EnqueueOptions,
  checked: CheckedEnqueue,
  requested: ExecutionRequest,
): Promise<OpenedRoot> {
  const { tenantId } = checked.access;
  const threadId = await threadOfNewRoot(parts, call, tenantId);
  const id = await claimedRootId(parts, call, tenantId, threadId);
  try {
    return await openedAs(parts, call, { ...id, checked, requested, threadId });
  } catch (error) {
    await closedUnused(parts, call, { tenantId, executionId: id.executionId });
    throw error;
  }
}

/** The root under the id claimed for it: its budgets, its blobs, its row. */
async function openedAs(
  parts: EnqueueParts,
  call: EnqueueOptions,
  root: RootId & {
    readonly checked: CheckedEnqueue;
    readonly requested: ExecutionRequest;
    readonly threadId: string;
  },
): Promise<OpenedRoot> {
  const { checked, requested, executionId, isReserved, threadId } = root;
  const { tenantId, ownerId } = checked.access;
  const { deps } = parts;
  // before anything is written: each budget's `maxSpend()` once, an exhausted one rejects the root
  await parts.admit({ ...requested, tenantId }, () =>
    openExecutionBudgets(deps, {
      executionId,
      threadId: call.threadId,
      start: checked.name,
      ownerId,
      contexts: checked.contexts,
    }),
  );
  const keyed = keyedBy(parts, call, {
    workflow: deps.config.name,
    start: checked.name,
    input: plainOf(checked.input),
  });
  // a failed offload deletes the files of a new id only: those of a reserved one may be the queued root's
  const { offload, offloadNew } = parts.inline;
  await (isReserved ? offload : offloadNew)(checked.input, { tenantId, ownerId: executionId });
  const row = await queuedRowOf(parts, checked, { executionId, threadId }, keyed).catch(
    async (error: unknown) => {
      // a payload no worker could read (past the codec's limit, #1689) is refused here, and its blobs go with it (best effort)
      if (isReserved) throw error;
      await deps.container
        .get(FileRepository)
        .deleteByOwner({ tenantId, ownerId: executionId })
        .catch(() => undefined);
      throw error;
    },
  );
  return {
    tenantId,
    executionId,
    threadId,
    ownerId,
    start: checked.name,
    input: checked.input,
    isReserved,
    row,
  };
}
