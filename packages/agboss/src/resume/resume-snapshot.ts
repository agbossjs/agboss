import type { JsonSchema } from "../dto/schema.js";
import type { LoopPolicySnapshot } from "../describe/snapshot-nodes.js";
import { versionOf } from "../turns/index.js";

/**
 * The resume snapshot (#1465, ADR-0043): what `agboss describe --json` says of an application's build that a
 * later build needs to decide whether an execution that rests under it may continue — a plain JSON document,
 * read by the CLI before a deployment and by the running build from its own store. It holds shapes, names and
 * counts, never a value, a prompt's text or a key. `snapshotFormatVersion` 2 is the first.
 *
 * Its `snapshotHash` is the hash of this document alone: a prompt or a body of `execute` that changes nothing
 * written here keeps it, which is the point (a prompt edit strands nobody); `buildId` (#1461) says that the
 * build changed, and `buildSequence` (the store's) orders the builds.
 */

/** The format this build writes and reads. A snapshot of a higher version is left to a newer build (ADR-0043). */
export const SNAPSHOT_FORMAT_VERSION = 2;

/** The state of one slot of a path scope, as the analyser keeps it. */
export enum SeenStatus {
  Current = "current",
  Outdated = "outdated",
  /** It may or may not hold a value (a branch of a failed launch). */
  Maybe = "maybe",
}

/** One slot of a scope and what it holds. */
export interface SeenSlot {
  readonly slot: string;
  readonly status: SeenStatus;
}

/** One reachable path scope at the entry of a node. */
export type ResumeScope = readonly SeenSlot[];

/** A field a node reads from the path scope. */
export interface ResumeRead {
  readonly slot: string;
  readonly isRequired: boolean;
  /** `historyOf(XDto)`: reads the earlier versions too, so an outdated value is no value. */
  readonly isHistory: boolean;
}

/** A value an edge puts on the path. */
export interface ResumeWrite {
  readonly slot: string;
  readonly isOptional: boolean;
}

/** One edge of the flow with what it writes. */
export interface ResumeEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly writes: readonly ResumeWrite[];
  /** A join edge: the values of the join, on top of the launching step's own. */
  readonly joinWrites?: readonly ResumeWrite[];
  /** A `join-error` edge: the settled answers of the failed launch, each as an optional value. */
  readonly settled?: readonly { readonly slot: string; readonly isSeveral: boolean }[];
  /** An `error` or `join-error` edge: the error class it takes. */
  readonly error?: string;
}

/** What an agent's loop checkpoints that a later build reads back (channel 2). */
export interface ResumeAgentLoop {
  /** `prepared.args` and `ToolTask` of a call in flight: each tool's input schema, by tool name. */
  readonly tools: Readonly<Record<string, JsonSchema>>;
  /** The names `answeredWith` holds: one per variant of the agent's output. */
  readonly answerTools: readonly string[];
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  /** Its declared spin protection (#1525); absent: none — an older contract has none either. */
  readonly loopPolicy?: LoopPolicySnapshot;
}

/** An action's undo, as an open entry holds it (channel 1). */
export interface ResumeUndo {
  readonly compensator: string;
  readonly committer?: string;
  /** The slots the undo reads: an open entry holds a snapshot of exactly these. */
  readonly reads: readonly string[];
}

/** Where an execution can rest, and what a later build needs to know of it. */
export interface ResumeNode {
  readonly kind: string;
  readonly reads: readonly ResumeRead[];
  /** The path scopes that reach the node, one per distinct state; collapsed to one at most `MAX_SCOPES` (the analyser's own). */
  readonly scopes: readonly ResumeScope[];
  readonly isCollapsed?: true;
  readonly maxVisits?: number;
  /** The hash of the PII policies at the node's model, as declared (rules, files action, model): absent when none. */
  readonly piiFingerprint?: string;
  /** An external task: the DTOs its answer is validated as (the class, or the variants of a `oneOf`). */
  readonly answer?: readonly string[];
  /**
   * `holdPolicy["required-input-missing"].ask` is on (#1571): an execution may rest here with an open ask for a
   * required read, answered as that field's DTO — the new build must still read it, and as a DTO that takes the answer.
   */
  readonly askMissingInput?: true;
  readonly agent?: ResumeAgentLoop;
  readonly undo?: ResumeUndo;
  /** A router: its routes' targets, by name. */
  readonly routes?: readonly string[];
  /** A child workflow: its name and the DTOs its finishes give. */
  readonly child?: { readonly workflow: string; readonly outputs: readonly string[] };
}

/** A launch's branches in the order a ticket indexes them (channel 4). */
export interface ResumeLaunch {
  readonly launcher: string;
  readonly targets: readonly string[];
  readonly isPerItem: boolean;
  /** The quorum as written, in one canonical line; absent for a plain join. */
  readonly quorum?: string;
  readonly arbiter?: string;
}

/** One row of the `.onError` table (channel 5). */
export interface ResumeErrorHandler {
  readonly at: string;
  readonly error: string;
  readonly by: string;
  readonly kind: string;
}

/** One workflow's resume contract: the six channels of ADR-0043. */
export interface WorkflowResumeContract {
  readonly starts: readonly string[];
  readonly nodes: Readonly<Record<string, ResumeNode>>;
  readonly edges: readonly ResumeEdge[];
  /** Every DTO of the workflow, by class name: the schema a scope value, an answer or an undo's snapshot is read as. */
  readonly schemas: Readonly<Record<string, JsonSchema>>;
  readonly launches: readonly ResumeLaunch[];
  readonly errorHandlers: readonly ResumeErrorHandler[];
  /** `ExecutionState.contexts` (channel 3): the tenant's and the execution's schema. */
  readonly contexts: { readonly tenant: JsonSchema; readonly execution: JsonSchema };
  /** The ceilings an execution in flight may already be past (channel 6). */
  readonly limits: { readonly maxSteps: number; readonly maxDepth?: number };
  /** The hash of what the workflow hands down to the children it launches: the application's and its own policies (channel 6, #1150, #1401). */
  readonly piiHandedDown: string;
  /** The classes of the application's own `FileRedactor` and `FileTranscriber`, by name: another one reads or hides another thing in the same file (channel 6, #1269). */
  readonly fileProcessors: { readonly redactor?: string; readonly transcriber?: string };
}

/** The resume snapshot of one application's build. */
export interface ResumeSnapshot {
  readonly snapshotFormatVersion: 2;
  readonly application: string;
  readonly workflows: Readonly<Record<string, WorkflowResumeContract>>;
}

/** The hash of a snapshot: equal compatibility facts, equal hash — whatever a prompt or a body says. */
export const snapshotHashOf = (snapshot: ResumeSnapshot): string => versionOf(snapshot);
