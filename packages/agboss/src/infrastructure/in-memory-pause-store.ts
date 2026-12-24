import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";
import type { ChildExecutionQueueWatch } from "./child-queue-results.js";
import type { AnsweredRoot } from "./root-wakes.js";
import { InMemoryPauseBook } from "./in-memory-pause-book.js";
import { stepOf } from "./in-memory-step.js";
import { copiedPause } from "./pause-copies.js";
import { pauseAtStepKey, stepKeysOfTree } from "./in-memory-pause-lookup.js";
import { timeoutChange } from "./pause-timeout-change.js";
import { holdShiftChange, takenChange, type HoldShift } from "./pause-hold-shift.js";
import { InMemoryPausePollStore } from "./in-memory-pause-polls.js";
import {
  isInPlace,
  type PauseTimeoutChange,
  type PauseReassignmentChange,
  type PauseRecipients,
  type PauseSeen,
} from "./pause-notices.js";
import {
  PauseStatus,
  type PauseAnswer,
  type PauseCancellation,
  type PauseExpiry,
  type PauseRecord,
  type PauseUntakenResolution,
} from "./pause-record.js";
import { reassignChange } from "./pause-reassign-transition.js";

import {
  cancelChange,
  decideChange,
  closeUntakenChange,
  expireChange,
  markSentChange,
  remindChange,
  resolveChange,
} from "./pause-transitions.js";

/**
 * The in-memory pause store's logic: behind `InMemoryPausedExecutionRepository`. A
 * change is planned by `pause-transitions.ts` (the same conditions every core store reads), then
 * applied with its notices, nothing that can fail in between: one synchronous step.
 */
export class InMemoryPauseStore extends InMemoryPausePollStore {
  protected readonly book = new InMemoryPauseBook(this.actors);
  /** Who is told of an answer recorded for the workers (#1614): every instance on this one store. */
  readonly #answerWatchers = new Set<{ readonly tell: (root: AnsweredRoot) => void }>();

  override watchAnswered(
    onAnswered: (root: AnsweredRoot) => void,
  ): Promise<ChildExecutionQueueWatch> {
    const watcher = { tell: onAnswered };
    this.#answerWatchers.add(watcher);
    return Promise.resolve({
      close: () => {
        this.#answerWatchers.delete(watcher);
        return Promise.resolve();
      },
    });
  }

  findOrCreateByStepKey(pause: PauseRecord): Promise<PauseRecord> {
    return stepOf(() => {
      if (this.database !== undefined) refusedIfErasedInMemory(this.database, pause, "openPause");
      const found = pauseAtStepKey(
        this.pauses(),
        pause.tenantId,
        pause.rootExecutionId,
        pause.stepKey,
      );
      if (found !== undefined) return copiedPause(found);
      // the record as kept: an assignee anonymised before the pause opened as its pseudonym (#1471)
      return copiedPause(this.book.insert(pause));
    });
  }

  findByTenantIdAndRootExecutionIdAndStepKey(
    tenantId: string,
    rootExecutionId: string,
    stepKey: string,
  ): Promise<PauseRecord | undefined> {
    const found = pauseAtStepKey(this.pauses(), tenantId, rootExecutionId, stepKey);
    return Promise.resolve(found === undefined ? undefined : copiedPause(found));
  }

  findByTenantIdAndPauseId(tenantId: string, pauseId: string): Promise<PauseRecord | undefined> {
    return Promise.resolve(this.book.find(tenantId, pauseId));
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly PauseRecord[]> {
    return Promise.resolve(
      this.pauses()
        .filter((pause) => pause.tenantId === tenantId && pause.rootExecutionId === rootExecutionId)
        .map(copiedPause),
    );
  }

  markSentByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    recipients: PauseRecipients,
    externalRef?: string,
    nextPollAt?: Date,
  ): Promise<boolean> {
    const sent = this.book.change(tenantId, pauseId, (pause) =>
      markSentChange(pause, recipients, externalRef, nextPollAt),
    );
    return Promise.resolve(sent?.status === PauseStatus.Pending);
  }

  resolveByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    seen?: PauseSeen,
    isForWorkers?: boolean,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() => {
      const resolved = this.book.change(tenantId, pauseId, (pause) =>
        resolveChange(pause, answer, at, recipients, seen),
      );
      if (resolved !== undefined && isForWorkers === true) this.#tellAnswered(resolved);
      return resolved;
    });
  }

  #tellAnswered({ tenantId, rootExecutionId }: PauseRecord): void {
    for (const { tell } of [...this.#answerWatchers]) tell({ tenantId, rootExecutionId });
  }

  decideByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    seen: PauseSeen,
  ): Promise<boolean> {
    return stepOf(
      () =>
        this.book.change(tenantId, pauseId, (pause) => decideChange(pause, answer, at, seen)) !==
        undefined,
    );
  }

  cancelByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseCancellation,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) =>
        cancelChange(pause, resolution, at, recipients),
      ),
    );
  }

  expireByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    expiry: PauseExpiry,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) => expireChange(pause, expiry, at, recipients)),
    );
  }

  closeUntakenByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseUntakenResolution,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) =>
        closeUntakenChange(pause, resolution, at, recipients),
      ),
    );
  }

  changeTimeoutByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    change: PauseTimeoutChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) => timeoutChange(pause, change, at, recipients)),
    );
  }

  shiftForHoldByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    shift: HoldShift,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) => holdShiftChange(pause, shift)),
    );
  }

  reassignByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    replacement: PauseReassignmentChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() => {
      const reassigned = this.book.change(tenantId, pauseId, (pause) =>
        reassignChange(pause, replacement, stepKeysOfTree(this.pauses(), pause), at, recipients),
      );
      if (reassigned === undefined) return undefined;
      // in place: the pause itself; otherwise its replacement
      return this.book.find(tenantId, isInPlace(replacement) ? pauseId : replacement.pauseId);
    });
  }

  remindByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean> {
    return stepOf(
      () =>
        this.book.change(tenantId, pauseId, (pause) => remindChange(pause, at, recipients)) !==
        undefined,
    );
  }

  markTakenByTenantIdAndPauseId(tenantId: string, pauseId: string): Promise<void> {
    this.book.change(tenantId, pauseId, takenChange);
    return Promise.resolve();
  }
}
