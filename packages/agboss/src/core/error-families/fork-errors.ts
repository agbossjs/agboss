import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";

/** The kinds of `ForkError`: `switch (error.kind)` is exhaustive. */
export enum ForkErrorKind {
  SourceNotFound = "source-not-found",
  UnknownStep = "unknown-step",
  AmbiguousVisit = "ambiguous-visit",
  ParallelBranchStep = "parallel-branch-step",
  PayloadCompacted = "payload-compacted",
  CheckpointUnreadable = "checkpoint-unreadable",
  RunningHeader = "running-header",
  SurrogateLiveRefused = "surrogate-live-refused",
  UnknownOverrideTarget = "unknown-override-target",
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
  | ForkError.SurrogateLiveRefused
  | ForkError.UnknownOverrideTarget;

/** The variants of `ForkError`, each with the facts it carries: node names and counts, never a value. */
export declare namespace ForkError {
  /** No kept record of the execution (never kept, expired or erased): there is nothing to fork from. */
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
  /** `dryRun: false` on a surrogated source needs `allowSurrogateLiveEffects`: surrogates are never written live by accident. */
  export type SurrogateLiveRefused = ErrorVariant<
    ForkErrorKind.SurrogateLiveRefused,
    "fork.surrogate-live-refused"
  > & { readonly sourceKind: string };
  /** An override names a component the workflow does not have. */
  export type UnknownOverrideTarget = ErrorVariant<
    ForkErrorKind.UnknownOverrideTarget,
    "fork.unknown-override-target"
  > & {
    readonly overrideKind: string;
    readonly target: string;
  };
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
    SurrogateLiveRefused: ForkError.SurrogateLiveRefused;
    UnknownOverrideTarget: ForkError.UnknownOverrideTarget;
  }
> = defineFamily({
  name: "ForkError",
  code: "fork",
  kinds: ForkErrorKind,
  variants: {
    SourceNotFound: [
      "no kept record of the execution: it was never kept, has expired or was erased",
    ],
    UnknownStep: ["the step is not a visit the source execution can be forked from"],
    AmbiguousVisit: ["the node ran more than once: name the visit to fork from"],
    ParallelBranchStep: [
      "the node runs only inside a parallel launch: fork from its launching node",
    ],
    PayloadCompacted: ["the source record was compacted: it has no steps to fork from"],
    CheckpointUnreadable: ["the source checkpoint could not be unsealed: it cannot be forked"],
    RunningHeader: ["the source execution is still running: it has no state to fork from"],
    SurrogateLiveRefused: [
      "a live fork of a surrogated source needs allowSurrogateLiveEffects: a surrogate is never written live by accident",
    ],
    UnknownOverrideTarget: ["an override names a component the workflow does not have"],
  },
});
