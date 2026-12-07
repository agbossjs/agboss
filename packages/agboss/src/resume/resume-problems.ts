/** The stable codes of the resume relation (#1465, ADR-0043), each printed as `[resume.…]`. */
export enum ResumeProblemCode {
  /** The workflow the execution rests in is not in the new build. */
  WorkflowRemoved = "resume.workflow-removed",
  /** The node it rests at is not in the new build: a renamed node is a removed one. */
  NodeRemoved = "resume.node-removed",
  /** The node it rests at is another kind of component. */
  NodeChanged = "resume.node-changed",
  /** A scope value is read as a DTO that no longer accepts it (channel 1). */
  IncompatibleScope = "resume.incompatible-scope",
  /** A node reached from the resting point reads a value nothing on the way holds (channel 1). */
  MissingValue = "resume.missing-value",
  /** The answer DTO of the pause target does not accept what the old one gave (channel 1). */
  IncompatibleAnswer = "resume.incompatible-answer",
  /** An open undo entry cannot be undone by the new build's undo (channel 1). */
  IncompatibleCompensation = "resume.incompatible-compensation",
  /** The agent loop's call in flight or its answer's variants do not fit the new agent (channel 2). */
  IncompatibleAgentLoop = "resume.incompatible-agent-loop",
  /** The tenant's or the execution's context no longer accepts the stored values (channel 3). */
  IncompatibleContext = "resume.incompatible-context",
  /** An open launch's branches, quorum or arbiter changed (channel 4). */
  IncompatibleLaunch = "resume.incompatible-launch",
  /** A router, an `.onError` handler or a child's finish the checkpoint depends on changed (channel 5). */
  IncompatibleRouting = "resume.incompatible-routing",
  /** A PII policy in effect at the node or after it is gone or changed (channel 6). */
  PiiPolicyChanged = "resume.pii-policy-changed",
  /** A ceiling is lower than one the execution may already be past (channel 6). */
  TightenedLimit = "resume.tightened-limit",
  /** The walk of the new graph was too large to finish: it cannot say. */
  AnalysisTooLarge = "resume.analysis-too-large",
  /** The snapshot is of a higher format than this build reads: left to a newer build. */
  NewerSnapshotFormat = "resume.newer-snapshot-format",
  /** A build of a higher rank took the execution last: an older build never downgrades it. */
  OlderBuild = "resume.older-build",
  /** The instance registered no build (an operator's read of the store): it has no rank, so it continues nothing. */
  BuildUnregistered = "resume.build-unregistered",
  /** The snapshot of the build that wrote the checkpoint is not in the store: fail closed. */
  SnapshotMissing = "resume.snapshot-missing",
  /** Where the execution rests could not be read: fail closed. */
  NodeUnknown = "resume.node-unknown",
}

/** One reason an execution resting at a node cannot continue under another build. */
export interface ResumeProblem {
  readonly code: ResumeProblemCode;
  readonly workflow: string;
  /** The node the execution rests at. */
  readonly node: string;
  /** What differs, by names and field paths — never a value of an execution. */
  readonly message: string;
}

/** A point where an execution can rest. */
export interface RestingPoint {
  readonly workflow: string;
  readonly node: string;
}
