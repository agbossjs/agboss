import type {
  ExecutionEndEvent,
  ExecutionErrorEvent,
  ExecutionStartEvent,
} from "../../core/observability.js";
import { CompensationStatus } from "../../flow/compensation.js";
import type { CompensationEndEvent } from "../../flow/observers/compensation-events.js";
import type { ExecutionLeaseTakeoverEvent } from "../../flow/observers/audit-log.js";

/**
 * What one run told its observers (#1623), on both instances: the public account the crash-recovery
 * invariants are checked on — the root's end (its finish and output, masked as observers read them),
 * its failure, each takeover of a lease and its tokens, each undo that ended.
 */

/** A root execution's end: where, and with what. */
export interface RootEnd {
  readonly finish: string;
  readonly output: unknown;
}

export class ChaosObserver {
  /** The workflows of the roots that started, by name. */
  readonly started = new Set<string>();
  readonly ends: RootEnd[] = [];
  readonly failures: Error[] = [];
  readonly takeovers: ExecutionLeaseTakeoverEvent[] = [];
  /** Undos that compensated, by the undone step's key. */
  readonly undone = new Map<string, number>();

  onExecutionStart(event: ExecutionStartEvent): void {
    if (event.parentExecutionId === undefined) this.started.add(event.workflow.name);
  }

  onExecutionEnd(event: ExecutionEndEvent): void {
    if (event.parentExecutionId === undefined)
      this.ends.push({ finish: event.finish.name, output: event.output });
  }

  onExecutionError(event: ExecutionErrorEvent): void {
    if (event.parentExecutionId === undefined) this.failures.push(event.error);
  }

  onExecutionLeaseTakeover(event: ExecutionLeaseTakeoverEvent): void {
    this.takeovers.push(event);
  }

  onCompensationEnd(event: CompensationEndEvent): void {
    if (event.status !== CompensationStatus.Compensated) return;
    const key = event.compensated.idempotencyKey;
    this.undone.set(key, (this.undone.get(key) ?? 0) + 1);
  }

  /** Whether the tree ended: at a finish or failed. */
  get isTreeOver(): boolean {
    return this.ends.length > 0 || this.failures.length > 0;
  }
}
