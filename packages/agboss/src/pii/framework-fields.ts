/**
 * The field names of what the framework hands to an observer, a log, a trace and a record: its events, its records and what
 * they hold. They are code, never data, so no detector is asked about them: an event keeps its fields when a project's detector
 * is stuck, and none is asked for the same names at every event. `tests/pii/framework-fields.test.ts` holds the list against
 * the types.
 */
const FRAMEWORK_FIELDS: ReadonlySet<string> = new Set(
  (
    "$summary action actionCalls actor after agent answer anyOwner approved args askedAt " +
    "assigneeGroups assigneeOrgId assignees at attempt attributes basis besides boundAt branch " +
    "branchIndex branchKeys builtFrom by byDelegate bytes byValueId cacheReadTokens " +
    "cacheWriteTokens caller callId category cause channel childPath children chunks clock " +
    "closedFirst code committer compensated compensates compensation compensations compensator " +
    "component config configHash content copyNumber costSource costUsd count currentExpiresAt " +
    "data decision declaration dense deps depth detail details dimension distance documents dtos " +
    "effects elementProducers embedDocuments endedAt entries error errors escalationLimits executionId " +
    "expiresAt expiryBound expiryProblem externalRef failure feedback fileId filename files " +
    "fileTranscripts filter finish firstAskedAt foreign frame fusion graph heldAt heldBy heldByBuildId " +
    "hmac hold holdEpoch holdReason id idempotencyKey inheritedUsage inline input inputTokens " +
    "isBlocked isExternallyPaused isFailedStep isForUndo isFramework isHeld isList isOptional isResultTruncated isSent " +
    "isShadow isTaken isUndoSettled itemIndex items itemType judge keyed key kind lastError launchedBy launchId ledger " +
    "ledgerKey lexical liftAt limit limits lineage listeners maskedError maxAttempts maxExpiresAt " +
    "maxExtensions maxReassignments maxTotalTimeout mediaType message messages mode model name " +
    "next nextActionAt node nodeId nodes observed operation orgId origin otherSteps others outdated outdatedValues output " +
    "outputTokens overrideInput ownerId parentExecutionId parts path pauseId pauseKey pauses " +
    "pending probability problem producer promptHash provider queryVector queuedAt reason reassignedFrom " +
    "reassignedTo record recordedReason remindAt rerank resolution resolvedAt respondent results retrieval " +
    "retrievalMode retrievals retrieve role rootExecutionId route run schemaHash scope scopeId " +
    "sequence servedBy sha256 shiftedHoldEpoch side signal sizeBytes skipped slot source spend " +
    "stack start startedAt startedVersion state status step stepKey steps summary target tenantId " +
    "text threadId threshold timeout toAnyOrg toAssignees toChannel tokens tool toolCall " +
    "toolCallId toolCalls toolLoopIteration topK toTarget traceparent trail type undo undoSkipped " +
    "unpauseReason url usage validationAttempts value valueId variant version view visitNumber " +
    "workflow"
  ).split(" "),
);

/** The key a file is held out of a value under while the mask reads the rest (`throughKeepingFiles`): this process's own. */
const KEPT_FILE = /^\$kept-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Whether a key is a name of the framework's own. */
export const isFrameworkField = (key: string): boolean =>
  FRAMEWORK_FIELDS.has(key) || KEPT_FILE.test(key);
