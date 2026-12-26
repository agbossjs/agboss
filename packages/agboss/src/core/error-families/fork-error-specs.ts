/** What each `ForkError` (#1621) says: why the fork is refused and, where there is one, the way round it. */
export const FORK_SPECS = {
  SourceNotFound: ["no kept record of the execution: it was never kept, has expired or was erased"],
  UnknownStep: ["the step is not a visit the source execution can be forked from"],
  AmbiguousVisit: ["the node ran more than once: name the visit to fork from"],
  ParallelBranchStep: ["the node runs only inside a parallel launch: fork from its launching node"],
  PayloadCompacted: ["the source record was compacted: it has no steps to fork from"],
  CheckpointUnreadable: ["the source checkpoint could not be unsealed: it cannot be forked"],
  RunningHeader: ["the source execution is still running: it has no state to fork from"],
  MissingInput: [
    "the source left no value for a required input of the step: fork from the step that gives it",
  ],
  NeedsDryRun: [
    "the option answers calls of a dry run only: a live fork would make the calls it is given for",
  ],
  UnkeptOverride: [
    "a prompt or model override is not kept with the execution, so a pause, a takeover or a child on a worker would go on without it: fork as a dry run, or deploy the change and fork then",
  ],
  UnknownOverrideTarget: ["an override names a component the workflow does not have"],
  UntrustedSource: [
    "a live fork starts from the application's own history or from a sealed export of it: this record has no valid seal, so it can only be forked as a dry run",
  ],
  LiveAfterApproval: [
    "an approval of the source allows nothing of another execution: fork live from the approval's step or before it, or as a dry run",
  ],
  OutdatedExport: [
    "the export is out of date: it holds an execution that was erased since, or that this application no longer knows; export again",
  ],
  InvalidRecord: [
    "the source record is not whole, or two different records have its id: export it again",
  ],
  CompensatedSource: [
    "work the fork would go on from was undone in the source: fork live from the first undone step or before it, or as a dry run",
  ],
  LiveAfterGuard: [
    "a check of the source is not made again for the fork: fork live from the check's step or before it, or as a dry run",
  ],
  UnendedSource: [
    "the source, or one it was forked from, has not ended and can still undo work the fork would go on from: wait for its end or cancel it, fork live from the first of these steps or before it, or as a dry run",
  ],
  UnsettledCall: [
    "nobody knows yet whether a call the source sent was carried out: fork live once the call is settled, or as a dry run",
  ],
  CallerChanged: [
    "the contexts are not provably the source's, whose steps the fork goes on from: give the source's own values, or fork as a dry run; a sensitive field with a value is masked in a kept record and proves nothing",
  ],
  GraphChanged: [
    "the workflow is not provably the one the source ran up to the step: fork live from its start, or as a dry run",
  ],
  SurrogateLiveRefused: [
    "the source's record holds masked values replaced by surrogates, and a live fork would send them on: fork as a dry run, pass surrogatePii: false on a paused/held checkpoint, or set allowSurrogateLiveEffects: true (--confirm-surrogate-live) to confirm",
  ],
  UnacknowledgedEffects: [
    "a live fork can do again what no business key is proven to hold back: name exactly these effects in acknowledgeNonIdempotentEffects",
  ],
} as const;
