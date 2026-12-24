import { erasing, erasedA2aDirectMessages, directMessageProbe } from "./in-memory-erase.js";
import type { DataMap } from "./data-map.js";
import { A2A_DIRECT_MESSAGE_DATA_MAP } from "./service-data-maps.js";
import { Injectable } from "../components/decorators.js";
import {
  A2ADirectMessageRepository,
  A2ADirectMessageSaveStatus,
  A2ADirectMessageState,
  type A2ADirectMessageAttempt,
  type A2ADirectMessageKey,
  type A2ADirectMessageRecord,
  type A2ADirectMessageReply,
  type A2ADirectMessageSave,
  type NewA2ADirectMessage,
} from "./a2a-direct-message.repository.js";
import { a2aMessageRowOf } from "./a2a-task-pages.js";
import type { A2AMessageRecord } from "./a2a-task.repository.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import type { StoreDescriptor } from "./execution-lease.repository.js";

/**
 * What every `A2ADirectMessageRepository` shares (#860): a new message's row, a page's checked
 * limit, and the claim of its id among the A2A task store's messages — a claim of no task (`taskId`
 * `""`) — with what `saveIfAbsent` answers for what it found.
 */

/** A message as `saveIfAbsent` keeps it: `InFlight`, its first attempt. */
export const savedA2ADirectMessageOf = (message: NewA2ADirectMessage): A2ADirectMessageRecord => ({
  endpoint: message.endpoint,
  tenantId: message.tenantId,
  ownerId: message.ownerId,
  messageId: message.messageId,
  requestHash: message.requestHash,
  skill: message.skill,
  contextId: message.contextId,
  state: A2ADirectMessageState.InFlight,
  attemptId: message.attemptId,
  startedAt: message.startedAt,
  expiresAt: message.expiresAt,
  callsModel: message.callsModel,
  createdAt: message.createdAt,
  ...(message.callerPeer === undefined ? {} : { callerPeer: message.callerPeer }),
  ...(message.meshBodyHash === undefined ? {} : { meshBodyHash: message.meshBodyHash }),
});

/** A page's limit, checked: a whole number from 1, so a sweep's paging always ends. */
export function checkedDirectMessageLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError(
      `a page of direct A2A messages holds a whole number from 1, not ${String(limit)}`,
    );
  return limit;
}

/** The task id of a direct message's claim among the task store's messages: no task has it. */
export const DIRECT_MESSAGE_CLAIM = "";

/** What a direct message claims among the task store's messages: its id, of no task. */
export const directMessageClaimOf = (message: NewA2ADirectMessage): A2AMessageRecord => ({
  endpoint: message.endpoint,
  tenantId: message.tenantId,
  ownerId: message.ownerId,
  messageId: message.messageId,
  requestHash: message.requestHash,
  taskId: DIRECT_MESSAGE_CLAIM,
  savedAt: message.createdAt,
});

/** What a store found of a message's id: the claim among the task store's messages, its own row. */
export interface DirectMessageFound {
  readonly claim: { readonly requestHash: string; readonly taskId: string } | undefined;
  readonly kept: A2ADirectMessageRecord | undefined;
}

/**
 * What `saveIfAbsent` answers for what a store found, in its atomic write: the row kept; the id
 * another message's (a task's claim, or a direct claim of other content); else `undefined` — save it.
 */
export function directSaveOf(
  found: DirectMessageFound,
  message: NewA2ADirectMessage,
): A2ADirectMessageSave | undefined {
  if (found.kept !== undefined)
    return { status: A2ADirectMessageSaveStatus.Kept, message: found.kept };
  const { claim } = found;
  const isOthers =
    claim !== undefined &&
    (claim.taskId !== DIRECT_MESSAGE_CLAIM || claim.requestHash !== message.requestHash);
  return isOthers ? { status: A2ADirectMessageSaveStatus.Taken } : undefined;
}

/** Whether attempt `attemptId` of a kept message is in flight and over by `now`. */
export const isExpiredAttempt = (
  message: A2ADirectMessageRecord,
  attemptId: string,
  now: Date,
): boolean =>
  message.state === A2ADirectMessageState.InFlight &&
  message.attemptId === attemptId &&
  message.expiresAt.getTime() <= now.getTime();

/** Whether `time` is before `cutoff`; an endpoint with no cutoff is never swept. */
export const isBefore = (time: Date, cutoff: Date | undefined): boolean =>
  cutoff !== undefined && time.getTime() < cutoff.getTime();

/** `work`'s result as a store's answer: a refused limit rejects, never throws. */
const answered = <T>(work: () => T): Promise<T> =>
  new Promise((resolve) => {
    resolve(work());
  });

/** A value as plain JSON, as the SQLite store keeps it: one comparison for both. */
const asStored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The built-in default (#860): the direct messages in this instance's memory, a copy of each in
 * and out — their ids claimed among the in-memory task store's messages (`InMemoryDatabase`).
 */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryA2ADirectMessageRepository extends A2ADirectMessageRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = A2A_DIRECT_MESSAGE_DATA_MAP;

  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  /**
   * @internal The container injects the instance's in-memory database: left out of the declarations.
   */
  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  saveIfAbsent(message: NewA2ADirectMessage): Promise<A2ADirectMessageSave> {
    const row = a2aMessageRowOf(message);
    const { a2aMessages: claims, a2aDirectMessages: messages } = this.database;
    const found = { claim: claims.get(row), kept: structuredClone(messages.get(row)) };
    const answer = directSaveOf(found, message);
    if (answer !== undefined) return Promise.resolve(answer);
    const saved = savedA2ADirectMessageOf(message);
    if (found.claim === undefined) claims.set(row, directMessageClaimOf(message));
    messages.set(row, structuredClone(saved));
    return Promise.resolve({ status: A2ADirectMessageSaveStatus.Saved, message: saved });
  }

  findByKey(key: A2ADirectMessageKey): Promise<A2ADirectMessageRecord | undefined> {
    const found = this.database.a2aDirectMessages.get(a2aMessageRowOf(key));
    return Promise.resolve(structuredClone(found));
  }

  completeIfInFlight(
    key: A2ADirectMessageKey,
    attemptId: string,
    reply: A2ADirectMessageReply,
    completedAt: Date,
  ): Promise<A2ADirectMessageRecord | undefined> {
    return this.#changed(key, attemptId, (kept) => ({
      ...kept,
      state: A2ADirectMessageState.Completed,
      reply: asStored(reply),
      completedAt,
    }));
  }

  retakeIfExpired(
    key: A2ADirectMessageKey,
    expiredAttemptId: string,
    next: A2ADirectMessageAttempt,
    now: Date,
  ): Promise<A2ADirectMessageRecord | undefined> {
    const kept = this.database.a2aDirectMessages.get(a2aMessageRowOf(key));
    if (kept === undefined || !isExpiredAttempt(kept, expiredAttemptId, now))
      return Promise.resolve(undefined);
    // accepted anew (#860 D2): its retention counts from the takeover
    return this.#changed(key, expiredAttemptId, (found) => ({
      ...found,
      ...next,
      createdAt: next.startedAt,
    }));
  }

  deleteIfInFlight(key: A2ADirectMessageKey, attemptId: string): Promise<boolean> {
    const row = a2aMessageRowOf(key);
    const kept = this.database.a2aDirectMessages.get(row);
    const isIt = kept?.state === A2ADirectMessageState.InFlight && kept.attemptId === attemptId;
    if (isIt) this.database.a2aDirectMessages.delete(row);
    return Promise.resolve(isIt);
  }

  findAllInFlightByExpiresAtBefore(
    now: Date,
    limit: number,
  ): Promise<readonly A2ADirectMessageRecord[]> {
    return answered(() =>
      structuredClone(
        [...this.database.a2aDirectMessages.values()]
          .filter((kept) => kept.state === A2ADirectMessageState.InFlight)
          .filter((kept) => kept.expiresAt.getTime() <= now.getTime())
          .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())
          .slice(0, checkedDirectMessageLimit(limit)),
      ),
    );
  }

  deleteExpired(cutoffsByEndpoint: ReadonlyMap<string, Date>, limit: number): Promise<number> {
    return answered(() => this.#removedBefore(cutoffsByEndpoint, checkedDirectMessageLimit(limit)));
  }

  #removedBefore(cutoffs: ReadonlyMap<string, Date>, limit: number): number {
    const { a2aMessages: claims, a2aDirectMessages: messages } = this.database;
    // an attempt in flight keeps its message (#860 D2): a lost one leaves by `deleteIfInFlight`; it has no `completedAt`
    const gone = [...messages.entries()]
      .flatMap(([row, kept]) =>
        kept.completedAt === undefined || !isBefore(kept.completedAt, cutoffs.get(kept.endpoint))
          ? []
          : [{ row, completedAt: kept.completedAt }],
      )
      .sort((a, b) => a.completedAt.getTime() - b.completedAt.getTime())
      .slice(0, limit);
    // a kept message's id is claimed by it alone: a direct claim, never a task's
    for (const { row } of gone) {
      messages.delete(row);
      claims.delete(row);
    }
    // at most `limit` claims more, of messages that went before (a failed attempt's)
    const orphans = [...claims.entries()].filter(
      ([row, claim]) =>
        claim.taskId === DIRECT_MESSAGE_CLAIM &&
        isBefore(claim.savedAt, cutoffs.get(claim.endpoint)) &&
        !messages.has(row),
    );
    for (const [row] of orphans.slice(0, limit)) claims.delete(row);
    return gone.length;
  }

  /** The message changed by `change` while `InFlight` under `attemptId`; `undefined` otherwise. */
  #changed(
    key: A2ADirectMessageKey,
    attemptId: string,
    change: (kept: A2ADirectMessageRecord) => A2ADirectMessageRecord,
  ): Promise<A2ADirectMessageRecord | undefined> {
    const row = a2aMessageRowOf(key);
    const kept = this.database.a2aDirectMessages.get(row);
    if (kept?.state !== A2ADirectMessageState.InFlight || kept.attemptId !== attemptId)
      return Promise.resolve(undefined);
    const written = change(kept);
    this.database.a2aDirectMessages.set(row, structuredClone(written));
    return Promise.resolve(structuredClone(written));
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedA2aDirectMessages);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = directMessageProbe(() => this.database);
}
