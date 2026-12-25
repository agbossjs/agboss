import { StoredMixedEffects, StoredStepEffects } from "./stored-effects.js";
import { assignmentOf } from "../channels/pause-assignment.js";
import { StoredRagCall } from "./stored-rag-call.js";
import { z } from "zod";
import { ExecutionStatus } from "../app/types.js";
import { CompensationEntryStatus } from "../flow/compensation.js";
import type { CompensationEntry, EntryLaunch } from "../flow/compensation.js";
import type { HandledErrorRecord } from "../flow/runtime/child-records.js";
import { BranchStatus, BranchVerdict, type LaunchRecord } from "../flow/runtime/launch/records.js";
import type { ScopeRecords } from "../flow/runtime/records.js";
import type { Compacted } from "../run/compaction.js";
import type { AgentExecutionOutput, ExecutionData } from "../run/types.js";
import { PauseKind } from "./pause-record.js";
import type { WaitingPause } from "../pause/types.js";
import {
  StoredCompensation,
  StoredCostReport,
  StoredError,
  StoredExecutionStep,
  StoredOrigin,
  StoredOutdatedValue,
  StoredScopeValue,
  StoredStepRecord,
  StoredToolCall,
} from "./stored-record-parts.js";
import { StoredEndedChild } from "./stored-ended.js";
import { storedCallsShape } from "./stored-calls.js";
import { StoredPauseToolCall } from "./stored-pause.js";
import { readStored, StoredComponent, StoredInstant, StoredTrailEntry } from "./stored-step.js";
import { PauseRespondent } from "../pause/respondent.js";

/**
 * A paused run as a store keeps it as JSON (`PausedExecution.run`), read whole and version tolerant
 * like the history record: only the 0.1.1 shape is read (no 0.1.0 name, no default for a missing
 * field: such a row is `StoreError.UnreadableRecord`); a key the type does not know is dropped. `budgetUsd` may be `Infinity` (a run without a cost limit: the store's JSON tags it and
 * the decoded value comes here). Parsing a value reads it: the type is asserted nowhere.
 */

const text = z.string();
const count = z.number();

const StoredBranch = z.object({
  nodeId: text,
  copyNumber: count,
  itemIndex: count.optional(),
  status: z.enum(BranchStatus),
  error: StoredError.optional(),
  verdict: z.enum(BranchVerdict).optional(),
  acceptedSequence: count.optional(),
  rejectedBy: z.array(text).optional(),
});

const StoredLaunch: z.ZodType<LaunchRecord> = z.object({
  launch: text,
  items: count,
  taken: count,
  branches: z.array(StoredBranch),
  isQuorumReached: z.boolean().optional(),
  group: z.object({ targets: z.array(text), priority: count.optional() }).optional(),
});

const StoredHandledError: z.ZodType<HandledErrorRecord> = z.object({
  error: StoredError,
  at: StoredComponent,
  by: StoredComponent,
});

const StoredScope: z.ZodType<ScopeRecords> = z.record(text, StoredScopeValue);

const StoredEntryLaunch: z.ZodType<EntryLaunch> = z.object({
  executionId: text,
  nodeId: text,
  visitNumber: count,
  itemIndex: count.optional(),
});

const StoredCompensationEntry: z.ZodType<CompensationEntry> = z.object({
  key: text,
  executionId: text,
  sequence: count,
  action: text,
  compensated: StoredStepRecord,
  compensator: text,
  committer: text.optional(),
  launchId: text.optional(),
  branchIndex: count.optional(),
  heldBy: text.optional(),
  childPath: z.array(text).optional(),
  launchedBy: z.array(StoredEntryLaunch).optional(),
  input: StoredScope,
  status: z.enum(CompensationEntryStatus),
  // whose its effects are (#1621): without them the undo of a restored entry would not ask
  foreign: StoredMixedEffects.optional(),
  isFailedStep: z.literal(true).optional(),
  isUndoSettled: z.literal(true).optional(),
  undoSkipped: StoredMixedEffects.optional(),
  effects: StoredStepEffects.optional(),
  undo: StoredCompensation.optional(),
});

const StoredData: z.ZodType<ExecutionData> = z.object({
  scope: StoredScope,
  outdatedValues: z.array(StoredOutdatedValue),
  lastError: StoredError.nullable(),
  launches: z.array(StoredLaunch).optional(),
  children: z.array(StoredEndedChild).optional(),
  handledErrors: z.array(StoredHandledError).optional(),
  compensations: z.array(StoredCompensationEntry).optional(),
  toolCalls: z.array(StoredToolCall).optional(),
  retrievals: z.array(StoredRagCall).default([]),
  ...storedCallsShape,
  steps: z.array(StoredExecutionStep).optional(),
  origin: StoredOrigin.optional(),
});

const StoredCompacted: z.ZodType<Compacted> = z.object({
  memory: text,
  fromTurn: count,
  toTurn: count,
  summaries: count,
  summaryQueueLength: count.optional(),
});

/** A pause a run waits on. */
const StoredWaiting = z
  .object({
    pauseId: text,
    kind: z.enum(PauseKind),
    respondent: z.enum(PauseRespondent),
    // 0.1.0's names are refused, never read: `agent` for `step`; `answeredBy` was the respondent's
    // alias on `WaitingPause`
    agent: z.never().optional(),
    answeredBy: z.never().optional(),
    step: text,
    target: text,
    channel: text.optional(),
    childExecutionId: text.optional(),
    itemIndex: count.optional(),
    // 0.1.0's name of `input` + `toolCall`: refused, never read
    ask: z.never().optional(),
    input: z.record(text, z.unknown()),
    toolCall: StoredPauseToolCall.optional(),
    assignees: z.array(text).optional(),
    assigneeGroups: z.array(text).optional(),
    assigneeOrgId: text.optional(),
    externalRef: text.optional(),
    // the deadline it was asked with, as `JSON.stringify` wrote it (`toISOString()`); a pause without one has none
    expiresAt: StoredInstant.optional(),
    trail: z.array(StoredTrailEntry),
  })
  .transform((stored, context): WaitingPause => {
    const { respondent, step, toolCall } = stored;
    const base = {
      pauseId: stored.pauseId,
      respondent,
      step,
      target: stored.target,
      ...(stored.channel === undefined ? {} : { channel: stored.channel }),
      childExecutionId: stored.childExecutionId,
      itemIndex: stored.itemIndex,
      input: stored.input,
      ...assignmentOf(stored),
      ...(stored.externalRef === undefined ? {} : { externalRef: stored.externalRef }),
      ...(stored.expiresAt === undefined ? {} : { expiresAt: stored.expiresAt }),
      trail: stored.trail,
    };
    if (stored.kind === PauseKind.ExternalTask && toolCall === undefined)
      return { ...base, kind: PauseKind.ExternalTask };
    if (stored.kind === PauseKind.Approval && toolCall !== undefined)
      return { ...base, kind: PauseKind.Approval, toolCall };
    context.addIssue({
      code: "custom",
      path: ["toolCall"],
      message: "missing or not what was written",
    });
    return z.NEVER;
  });

const StoredRun = z.object({
  status: z.literal(ExecutionStatus.Paused),
  start: text,
  startInput: z.unknown(),
  path: z.array(text),
  finish: text.optional(),
  output: z.unknown().optional(),
  // a run without a cost limit has Infinity (z.number() rejects it)
  budgetUsd: z.number().or(z.literal(Infinity)),
  cost: StoredCostReport,
  threadId: text,
  tenantId: text,
  turnId: text,
  // 0.1.0's name of `turnId`: refused, never read
  ternId: z.never().optional(),
  data: StoredData,
  compacted: z.array(StoredCompacted).optional(),
  traceUrl: text.optional(),
  runId: text,
  pending: z.array(StoredWaiting),
  startedVersion: text.optional(),
});

/** A paused run from the JSON a store kept (decoded: its non-finite numbers restored), or unreadable. */
export const pausedRunOfValue = (value: unknown): AgentExecutionOutput =>
  readStored(StoredRun, value, "paused run", ["threadId", "runId"]);
