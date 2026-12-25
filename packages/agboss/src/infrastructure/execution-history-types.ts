import type { PauseActor } from "../channels/pause-contexts.js";
import type { ErrorRecord } from "../core/error-record.js";
import type { WorkflowRecord } from "../flow/context/execution-context.js";
import type { ExecutionRecord } from "../flow/runtime/execution-record.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import type { ExecutionAuditEventRecord } from "./execution-audit-log.repository.js";
import type { OutboundCallRecord } from "./outbound-call.repository.js";

/** The records of the execution history (#401, #1030): what a kept root execution is, its feedback and its anomaly marks. */

/** How a kept execution stands: moving, resting at a pause, or ended. */
export enum ExecutionHistoryStatus {
  /** Started and moving: its header row, written before its first step (#1030). */
  Running = "running",
  Paused = "paused",
  Finished = "finished",
  Failed = "failed",
  Stopped = "stopped",
  Cancelled = "cancelled",
}

/** The application instance that wrote a record. */
export interface ApplicationRecord {
  readonly name: string;
  readonly version: string;
  readonly instanceId: string;
}

/** The context values an execution ran with (#261), masked: its tenant and its execution fields. */
export interface ExecutionContextRecord {
  readonly tenant: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
}

/**
 * One piece of feedback on an execution (#1030): what a user or an operator said of it, its free
 * text masked by the workflow's PII policies before it is kept.
 */
export interface ExecutionFeedbackEntry {
  /** When it was given (ISO 8601, the application's `Clock`). */
  readonly recordedAt: string;
  /** How good the execution was: from -1 (bad) to 1 (good). */
  readonly score: number;
  /** Who gave it or how, in the caller's words (`thumbs`, `operator-review`). */
  readonly kind: string;
  /** Free-text tags, masked. */
  readonly tags: readonly string[];
  /** Free text, masked. */
  readonly comment?: string;
  /** What came of it for the person (`resolved`, `escalated`), in the caller's words. */
  readonly outcome?: string;
}

/** A mark that an execution is worth keeping whole: a payload compaction leaves it alone. */
export interface ExecutionAnomalyMark {
  /** Why it was marked, in a code. */
  readonly code: string;
  /** When (ISO 8601, the application's `Clock`). */
  readonly markedAt: string;
}

/**
 * What a whole tree cost and how long it took (#1550), kept inside the record's JSON so a payload
 * compaction (#865) leaves it: the numbers the expected cost and latency by percentile read. Counts and
 * milliseconds only — never an id, a tenant or a value of the execution.
 */
export interface ExecutionTreeSummary {
  /** What the whole tree spent: the root's spend holds its children's. */
  readonly totalUsd: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  /** `wallDurationMs - pauseWaitMs`: the time it ran, its human waits left out. */
  readonly activeDurationMs: number;
  /** From its start to its end, waits included. */
  readonly wallDurationMs: number;
  /** The time some pause of its tree was open: overlapping pauses counted once. */
  readonly pauseWaitMs: number;
  /** The build that ran it (`manifestHash` of an attested one); absent when the instance had none. */
  readonly buildId?: string;
  /** The digest of the resume snapshot of the assembly that ran it. */
  readonly snapshotHash?: string;
  /** The profiles it ran under, as named (`prod+economy`). */
  readonly profile?: string;
}

/** An undoable action that still runs while its tree ends (#1850). */
export interface OwedEffect {
  /** The action's name. */
  readonly name: string;
  /** The execution that runs it: a child's. */
  readonly executionId: string;
}

/** What one wait of an ending tree still owes, as its lease's holder reports it (#1850, `recordOwedEffects`). */
export interface OwedEffectsReport {
  /** The lease the holder waits under, and its token: a report of an earlier token than the row knows is refused. */
  readonly leaseExecutionId: string;
  readonly token: number;
  /** What it waits for: the child it gave up, or the root for the whole tree. */
  readonly waitsFor: string;
  /** The actions; none: the wait is over. */
  readonly effects: readonly OwedEffect[];
}

/** Where an operator's directive stands (#1529, `app.steer`), as the history keeps it. */
export enum ExecutionSteerStatus {
  /** Recorded on the tree's fence row; no `@Agent` has read it yet. */
  Pending = "pending",
  /** A later directive replaced it before any agent read it: never delivered. */
  Superseded = "superseded",
  /** An `@Agent`'s model call read it as a trusted reminder. */
  Consumed = "consumed",
  /** The tree ended (or moved past the agent it named) without that agent reading it: never delivered elsewhere. */
  MissedTargetAgent = "missed-target-agent",
}

/**
 * One operator directive of an execution (#1529): who gave it and what became of it — never its
 * instruction, which only the tree's fence row and the agent's model call carry. The entry is merged by
 * `steerId` (`ExecutionHistoryRepository.recordSteer`): a settled status (anything but `Pending`) is
 * never moved again, and the fields of the recording are kept whichever write landed first.
 */
export interface ExecutionSteerEntry {
  readonly steerId: string;
  readonly status: ExecutionSteerStatus;
  /** Who steered: indexed and anonymised like every actor of the history (#1471). */
  readonly actor?: PauseActor | undefined;
  /** The `@Agent` it was for; absent: the next agent of the tree. */
  readonly targetAgent?: string | undefined;
  /** When it was recorded (ISO 8601, the application's `Clock`). */
  readonly createdAt?: string | undefined;
  /** When it settled (ISO 8601, the application's `Clock`). */
  readonly settledAt?: string | undefined;
  /** The `@Agent` that read it, and the execution it ran in (a child's id when a child's agent did). */
  readonly consumedBy?: string | undefined;
  readonly consumedByExecutionId?: string | undefined;
}

/** The visit that ended an execution (#1664): where it was in the graph, no text and nothing of a person. */
export interface ExecutionFailedStep {
  readonly nodeId: string;
  readonly visitNumber: number;
}

/** What a node of a workflow was, as digests (#1621). */
export interface ExecutionNodeProof {
  /** Its declaration, and the texts and policies its models read. */
  readonly component: string;
  /** Where it leads, and on what. */
  readonly exits: string;
}

/** Every node of the workflow that ran, by node id. */
export type ExecutionGraphProof = Readonly<Record<string, ExecutionNodeProof>>;
/** One root execution as the history keeps it: its record and its identity. */
export interface ExecutionHistoryRecord extends ExecutionRecord {
  readonly executionId: string;
  /** Its tree's root: its own id (only roots are kept; its children are in `children`). */
  readonly rootExecutionId: string;
  /** The execution it was launched by; none for a root (a mesh caller is its `origin`). */
  readonly parentExecutionId?: string;
  readonly threadId: string;
  readonly tenantId: string;
  readonly application: ApplicationRecord;
  readonly workflow: WorkflowRecord;
  readonly status: ExecutionHistoryStatus;
  /** When it started and, once it ended, when it ended (ISO 8601, the application's `Clock`). */
  readonly startedAt: string;
  readonly endedAt?: string;
  /** Where it started and with what (its start's input). */
  readonly start: ComponentRecord;
  readonly input: unknown;
  /** Where it finished and with what; none unless it finished. */
  readonly finish?: ComponentRecord;
  readonly output?: unknown;
  /** Its context values — a field marked `sensitive` hidden. */
  readonly contexts: ExecutionContextRecord;
  /** What failed or cancelled it; none otherwise. */
  readonly error?: ErrorRecord;
  /**
   * The visit `error` ended it in (#1664), the last of `steps` until a payload compaction removes those: this name stays. Absent for
   * an execution no visit ended, and in a record saved before it.
   */
  readonly failedStep?: ExecutionFailedStep | undefined;
  /**
   * `true` when its checkpoint could not be unsealed (#1401) as it was stopped (#1458: `app.stop` overrides
   * the framework's hold when the key is lost for good): the record is the header only — ids, status, times —
   * and carries no path, scope, spend or contexts. Absent otherwise.
   */
  readonly checkpointUnreadable?: true;
  /**
   * Its tree's rows of the audit log (#501) when the record was saved, oldest first: who took its
   * lease over and which of its steps were handed over. None in a record saved before #501.
   */
  readonly auditLog?: readonly ExecutionAuditEventRecord[];
  /**
   * Every call its tree made that left the system (#505), in the order recorded, masked like the
   * record — so `agboss executions export` carries them. None in a record saved before #505.
   */
  readonly outboundCalls?: readonly OutboundCallRecord[];
  /**
   * `true` when its tree's outbound calls could not be unsealed (#1763: the PII secret they were sealed under is
   * lost) as the record was saved: `outboundCalls` is then absent, which does not say that no call was made.
   */
  readonly outboundCallsUnreadable?: true;
  /**
   * What people said of it (#1030), oldest first. Written only by `appendFeedback`: a `save` keeps
   * the entries the row already has, so none is lost to a save of the same execution.
   */
  readonly feedback: readonly ExecutionFeedbackEntry[];
  /** Its anomaly marks; a `save` keeps those the row already has. */
  readonly anomalies: readonly ExecutionAnomalyMark[];
  /**
   * Its operators' directives (#1529), oldest first. Written only by `recordSteer`: a `save` keeps the
   * entries the row already has, and a payload compaction keeps them too. Absent while it has none.
   */
  readonly steers?: readonly ExecutionSteerEntry[] | undefined;
  /**
   * The undoable actions that still run while its tree ends (#1850): a child on another instance was told to stop, and the
   * undo waits until it did. At most 50; absent when nothing is owed, when the tree has settled, and in an application that
   * keeps no history. A report for people, refreshed every few seconds: it may be a moment old, and nothing decides by it.
   */
  readonly owedEffects?: readonly OwedEffect[] | undefined;
  /** What `recordOwedEffects` compares (internal): no application's read shows it. */
  readonly owedEffectReports?: readonly OwedEffectsReport[] | undefined;
  /**
   * `true` when a payload compaction (#865, `compactPayloadsBefore`) stripped its heavy payloads: the
   * record is the header, the path, the spend, the error, the finish, `feedback` and `anomalies` only —
   * no input or output, no scope, steps, tool calls, retrievals, action and A2A calls, file transcriptions, children, pauses, contexts, audit rows
   * or outbound calls. A trace promotion (`--from-execution`) and `mine-traces` refuse it.
   * Absent otherwise.
   */
  readonly payloadCompacted?: true;
  /**
   * What its tree cost and how long it ran (#1550), set when it ended; none while it runs or rests, and
   * none in a record saved before #1550 (`treeSummaryOf` derives one from `spend` and its times). Kept
   * by a payload compaction.
   */
  readonly treeSummary?: ExecutionTreeSummary;
  /** For a fork (#1621): the execution it was made from, whose steps up to its own are in `steps` as replayed. Absent for any other. */
  readonly replayOf?: string;
  /** What the nodes of its workflow were when it was saved (#1621): what a live fork of it compares. None in a record saved before. */
  readonly graph?: ExecutionGraphProof;
}
