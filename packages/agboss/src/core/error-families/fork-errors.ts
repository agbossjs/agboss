import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";
import { FORK_SPECS } from "./fork-error-specs.js";

/** The kinds of `ForkError`: `switch (error.kind)` is exhaustive. */
export enum ForkErrorKind {
  SourceNotFound = "source-not-found",
  UnknownStep = "unknown-step",
  AmbiguousVisit = "ambiguous-visit",
  ParallelBranchStep = "parallel-branch-step",
  PayloadCompacted = "payload-compacted",
  CheckpointUnreadable = "checkpoint-unreadable",
  RunningHeader = "running-header",
  MissingInput = "missing-input",
  NeedsDryRun = "needs-dry-run",
  UnkeptOverride = "unkept-override",
  UnknownOverrideTarget = "unknown-override-target",
  UntrustedSource = "untrusted-source",
  LiveAfterApproval = "live-after-approval",
  OutdatedExport = "outdated-export",
  InvalidRecord = "invalid-record",
  CompensatedSource = "compensated-source",
  LiveAfterGuard = "live-after-guard",
  UnendedSource = "unended-source",
  UnsettledCall = "unsettled-call",
  CallerChanged = "caller-changed",
  GraphChanged = "graph-changed",
  SurrogateLiveRefused = "surrogate-live-refused",
  UnacknowledgedEffects = "unacknowledged-effects",
}

/** A fork of an execution (`app.fork`, `agboss executions fork`, #1621) refused before any model call. */
export type ForkError =
  | ForkError.SourceNotFound
  | ForkError.UnknownStep
  | ForkError.AmbiguousVisit
  | ForkError.ParallelBranchStep
  | ForkError.PayloadCompacted
  | ForkError.CheckpointUnreadable
  | ForkError.RunningHeader
  | ForkError.MissingInput
  | ForkError.NeedsDryRun
  | ForkError.UnkeptOverride
  | ForkError.UnknownOverrideTarget
  | ForkError.InvalidRecord
  | ForkError.UntrustedSource
  | ForkError.LiveAfterApproval
  | ForkError.OutdatedExport
  | ForkError.CompensatedSource
  | ForkError.LiveAfterGuard
  | ForkError.UnendedSource
  | ForkError.UnsettledCall
  | ForkError.CallerChanged
  | ForkError.GraphChanged
  | ForkError.SurrogateLiveRefused
  | ForkError.UnacknowledgedEffects;

/** The variants of `ForkError`, each with the facts it carries: node names and counts, never a value. */
export declare namespace ForkError {
  /** No kept record of the execution (never kept, expired or erased), or one of a thread that is not the caller's: the two are not told apart. */
  export type SourceNotFound = ErrorVariant<
    ForkErrorKind.SourceNotFound,
    "fork.source-not-found"
  > & { readonly executionId: string };
  /** The step is no addressable `<nodeId>:<visit>` of the source: `targets` lists every one that is. */
  export type UnknownStep = ErrorVariant<ForkErrorKind.UnknownStep, "fork.unknown-step"> & {
    readonly nodeId: string;
    readonly targets: readonly string[];
  };
  /** The node ran more than once and the step names no visit: `visits` lists the `<nodeId>:<visit>` to choose from. */
  export type AmbiguousVisit = ErrorVariant<
    ForkErrorKind.AmbiguousVisit,
    "fork.ambiguous-visit"
  > & {
    readonly nodeId: string;
    readonly visits: readonly string[];
  };
  /** The node runs only inside a parallel launch: `launchedBy` is the node to fork from instead. */
  export type ParallelBranchStep = ErrorVariant<
    ForkErrorKind.ParallelBranchStep,
    "fork.parallel-branch-step"
  > & {
    readonly nodeId: string;
    readonly launchedBy: string | undefined;
  };
  /** A payload compaction stripped the record: it has no steps to rehydrate. */
  export type PayloadCompacted = ErrorVariant<
    ForkErrorKind.PayloadCompacted,
    "fork.payload-compacted"
  > & { readonly executionId: string };
  /** The checkpoint of the source could not be unsealed: its record is the header only. */
  export type CheckpointUnreadable = ErrorVariant<
    ForkErrorKind.CheckpointUnreadable,
    "fork.checkpoint-unreadable"
  > & { readonly executionId: string };
  /** The source is a header row of an execution still moving: it has no state to rehydrate. */
  export type RunningHeader = ErrorVariant<ForkErrorKind.RunningHeader, "fork.running-header"> & {
    readonly executionId: string;
  };
  /** The rebuilt state has no value for a required input of the step: `field` is its name, `producers` the nodes that give it. */
  export type MissingInput = ErrorVariant<ForkErrorKind.MissingInput, "fork.missing-input"> & {
    readonly nodeId: string;
    readonly field: string;
    readonly producers: readonly string[];
  };
  /** What only a dry run honours, asked of a live fork: `option` names it. */
  export type NeedsDryRun = ErrorVariant<ForkErrorKind.NeedsDryRun, "fork.needs-dry-run"> & {
    readonly option: string;
  };
  /** A prompt or a model override on a live fork: it is not kept, so a pause, a takeover or a remote child would go on without it. */
  export type UnkeptOverride = ErrorVariant<
    ForkErrorKind.UnkeptOverride,
    "fork.unkept-override"
  > & { readonly option: string };
  /** An override of a component that neither the workflow nor a child of it has: it would answer nothing. */
  export type UnknownOverrideTarget = ErrorVariant<
    ForkErrorKind.UnknownOverrideTarget,
    "fork.unknown-override-target"
  > & {
    readonly overrideKind: string;
    readonly target: string;
  };
  /** A handed-in record nobody vouches for, on a live fork: it has no seal of this application, or was changed since. */
  export type UntrustedSource = ErrorVariant<
    ForkErrorKind.UntrustedSource,
    "fork.untrusted-source"
  > & { readonly executionId: string };
  /** A live fork after an approval of the source: `approvals` lists each as `<nodeId>:<visit>`; fork from the first of them or before it. */
  export type LiveAfterApproval = ErrorVariant<
    ForkErrorKind.LiveAfterApproval,
    "fork.live-after-approval"
  > & { readonly approvals: readonly string[] };
  /** A handed-in record of an execution erased since the export, or, for a live fork, one this application does not know. */
  export type OutdatedExport = ErrorVariant<
    ForkErrorKind.OutdatedExport,
    "fork.outdated-export"
  > & { readonly executionId: string };
  /** The source record is not whole (`problem`: the part it lacks) or two different ones have its id (`"ambiguous"`). */
  export type InvalidRecord = ErrorVariant<ForkErrorKind.InvalidRecord, "fork.invalid-record"> & {
    readonly executionId: string;
    readonly problem: string;
  };
  /** A live fork after a step whose work was undone, by the source or by one it was forked from: `steps` as `<nodeId>:<visit>`. */
  export type CompensatedSource = ErrorVariant<
    ForkErrorKind.CompensatedSource,
    "fork.compensated-source"
  > & {
    readonly steps: readonly string[];
  };
  /** A live fork after a check that is not made again: a guardrail, or an action that only reads and gives nothing: `guards` as `<nodeId>:<visit>`. */
  export type LiveAfterGuard = ErrorVariant<
    ForkErrorKind.LiveAfterGuard,
    "fork.live-after-guard"
  > & {
    readonly guards: readonly string[];
  };
  /** A live fork after steps with an undo (`steps`) of an execution that has not ended: the source, or one it was forked from. */
  export type UnendedSource = ErrorVariant<ForkErrorKind.UnendedSource, "fork.unended-source"> & {
    readonly executionId: string;
    readonly steps: readonly string[];
  };
  /** A live fork while calls of the source, or of one it was forked from, have no known outcome: `calls` as `<nodeId>:<visit>`. */
  export type UnsettledCall = ErrorVariant<ForkErrorKind.UnsettledCall, "fork.unsettled-call"> & {
    readonly executionId: string;
    readonly calls: readonly string[];
  };
  /** A live fork for contexts that are not provably the source's: `fields` as `tenant.<field>` or `execution.<field>`. */
  export type CallerChanged = ErrorVariant<ForkErrorKind.CallerChanged, "fork.caller-changed"> & {
    readonly fields: readonly string[];
  };
  /** A live fork over nodes (`nodes`) that are not provably what the source ran: the workflow changed up to the step, or the record cannot tell. */
  export type GraphChanged = ErrorVariant<ForkErrorKind.GraphChanged, "fork.graph-changed"> & {
    readonly nodes: readonly string[];
  };
  /** A live fork on masked values replaced by surrogates without `allowSurrogateLiveEffects: true`: `fields` by path. */
  export type SurrogateLiveRefused = ErrorVariant<
    ForkErrorKind.SurrogateLiveRefused,
    "fork.surrogate-live-refused"
  > & {
    readonly fields: readonly string[];
  };
  /**
   * A live fork whose `acknowledgeNonIdempotentEffects` is not the list of effects it can reach: `effects` were not named,
   * `unknown` are named and cannot be reached.
   */
  export type UnacknowledgedEffects = ErrorVariant<
    ForkErrorKind.UnacknowledgedEffects,
    "fork.unacknowledged-effects"
  > & { readonly effects: readonly string[]; readonly unknown: readonly string[] };
}

/** `ForkError`: the family's constructor and its variants'. */
export const ForkError: FamilyConstructor<
  ForkError,
  {
    SourceNotFound: ForkError.SourceNotFound;
    UnknownStep: ForkError.UnknownStep;
    AmbiguousVisit: ForkError.AmbiguousVisit;
    ParallelBranchStep: ForkError.ParallelBranchStep;
    PayloadCompacted: ForkError.PayloadCompacted;
    CheckpointUnreadable: ForkError.CheckpointUnreadable;
    RunningHeader: ForkError.RunningHeader;
    MissingInput: ForkError.MissingInput;
    NeedsDryRun: ForkError.NeedsDryRun;
    UnkeptOverride: ForkError.UnkeptOverride;
    UnknownOverrideTarget: ForkError.UnknownOverrideTarget;
    UntrustedSource: ForkError.UntrustedSource;
    LiveAfterApproval: ForkError.LiveAfterApproval;
    OutdatedExport: ForkError.OutdatedExport;
    InvalidRecord: ForkError.InvalidRecord;
    CompensatedSource: ForkError.CompensatedSource;
    LiveAfterGuard: ForkError.LiveAfterGuard;
    UnendedSource: ForkError.UnendedSource;
    UnsettledCall: ForkError.UnsettledCall;
    CallerChanged: ForkError.CallerChanged;
    GraphChanged: ForkError.GraphChanged;
    SurrogateLiveRefused: ForkError.SurrogateLiveRefused;
    UnacknowledgedEffects: ForkError.UnacknowledgedEffects;
  }
> = defineFamily({
  name: "ForkError",
  code: "fork",
  kinds: ForkErrorKind,
  variants: FORK_SPECS,
});
