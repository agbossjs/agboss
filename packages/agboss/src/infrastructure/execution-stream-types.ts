import type { StepRecord } from "../flow/context/execution-context.js";
import type { ToolCallStatus } from "../flow/runtime/tool-calls.js";
import type { ResumeReason, SteerOutcome } from "../core/observability.js";
import type { StreamDiscardReason, StreamStep } from "../run/types.js";
import type { HoldReason } from "./execution-hold.js";
import type {
  AuditEventStep,
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
} from "./execution-audit-log.repository.js";

/**
 * The events of an execution tree's timeline (#1613) and how a store keeps them: one monotonically
 * sequenced stream per tree, resumable from any `afterSequence` cursor on any instance. A row never
 * carries an `actor` (so an actor's anonymisation, #1471, never rewrites a stream row) and never an
 * unmasked text: what is written here was masked before it was persisted (#1150).
 */

/** Who a stream is read for: a chat client sees the chat-safe events, an operator the whole timeline. */
export type ExecutionStreamView = "client" | "operator";

/** What happened, as the timeline tells it; the operator-only kinds are filtered out of the `"client"` view. */
export type ExecutionTimelineEvent =
  | {
      readonly kind: "cursor-expired";
      readonly requestedAfterSequence: number;
      readonly firstAvailableSequence: number;
    }
  /** At least once per execution, as `onExecutionStart` is (#1609): a root begun again tells it again. */
  | { readonly kind: "execution-started"; readonly start: string; readonly threadId: string }
  | { readonly kind: "text-delta"; readonly step: StreamStep; readonly delta: string }
  | { readonly kind: "discarded"; readonly step: StreamStep; readonly reason: StreamDiscardReason }
  | { readonly kind: "tool-call"; readonly step: StreamStep; readonly tool: string }
  | {
      readonly kind: "execution-paused";
      readonly isHeld?: boolean;
      readonly holdReason?: HoldReason;
      readonly pendingCount: number;
    }
  | { readonly kind: "execution-resumed"; readonly reason: ResumeReason }
  | {
      readonly kind: "execution-ended";
      readonly status: "finished" | "stopped" | "cancelled" | "failed";
      readonly finish?: string;
      readonly errorCode?: string;
    }
  | { readonly kind: "step-started"; readonly step: StepRecord }
  | {
      readonly kind: "step-ended";
      readonly step: StepRecord;
      readonly decision?: string;
      /** The step's own spend, when it is known; absent otherwise, never 0 (#1613). */
      readonly costUsd?: number;
      readonly durationMs: number;
      readonly errorCode?: string;
    }
  | {
      readonly kind: "tool-ended";
      readonly step: StepRecord;
      readonly status: ToolCallStatus;
      readonly isResultTruncated: boolean;
    }
  | {
      readonly kind: "rag-retrieved";
      readonly step: StepRecord;
      readonly rag: string;
      readonly mode: "lexical" | "dense" | "hybrid";
      readonly resultsCount: number;
    }
  | {
      readonly kind: "lease-takeover";
      readonly leaseExecutionId: string;
      readonly token: number;
      readonly previousToken?: number;
      readonly holderInstanceId: string;
      readonly reason: LeaseTakeoverReason;
    }
  | {
      readonly kind: "step-handed-over";
      readonly step: AuditEventStep;
      readonly token: number;
      readonly holderInstanceId: string;
      readonly reason: HandOverReason;
      readonly site: HandOverSite;
    }
  | {
      readonly kind: "execution-steered";
      readonly steerId: string;
      readonly outcome: SteerOutcome;
      readonly targetAgent?: string;
    };

/** One event of a tree's stream, with the cursor a reader resumes from. */
export interface SequencedExecutionEvent {
  /** From 1 and gapless within a tree, assigned by the store. */
  readonly sequence: number;
  /** When it happened (ISO 8601, the application's `Clock`). */
  readonly at: string;
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly executionId: string;
  readonly parentExecutionId?: string | undefined;
  readonly workflow: string;
  readonly event: ExecutionTimelineEvent;
}

/** A tree's stream: its tenant and root, and the owner and thread an erasure and a reader's check select it by. */
export interface ExecutionStreamTreeKey {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
}

/** What one `appendBatch` says of the tree. */
export interface ExecutionStreamAppendOptions {
  /** The tree ended with this batch: its stream is complete (a later non-terminal batch reopens it). */
  readonly isTerminal?: boolean | undefined;
  /** The ring buffer: a tree keeps at most this many events (a whole number of 1 or more). */
  readonly maxEventsPerTree: number;
  /** When an ended tree's stream may be removed; absent: left as it was. */
  readonly expiresAt?: Date | undefined;
}

/** A page of a tree's stream. */
export interface ExecutionStreamSlice {
  /** The events after the cursor, oldest first. */
  readonly events: readonly SequencedExecutionEvent[];
  /** The oldest sequence the ring buffer still holds (above 1 once it trimmed). */
  readonly firstAvailableSequence: number;
  /** The newest sequence written. */
  readonly lastSequence: number;
  /** Whether the tree ended: no event comes after `lastSequence`. */
  readonly isTerminal: boolean;
}

/** A push wake-up (`watchTree`): closed when the reader is done. */
export interface ExecutionStreamWatch {
  close(): Promise<void>;
}
