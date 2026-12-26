import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp, ExecutionFeedbackRequest } from "../app/types.js";
import { refuseUnknownFields } from "../app/query-fields.js";
import { HistoryError } from "../core/error-families/history-errors.js";
import { type DtoIssue, invalidDto } from "../dto/errors.js";
import { tenantRead } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type {
  ExecutionFeedbackEntry,
  ExecutionHistoryRecord,
  ExecutionHistoryRepository,
} from "../infrastructure/execution-history.repository.js";
import { NO_OBSERVABILITY_MASK, type ObservabilityMask } from "../pii/observability-mask.js";

/**
 * `app.recordFeedback` (#1030): what a user or an operator says of a kept execution, appended to its
 * history row in one atomic step — while the execution runs, rests paused or has ended — so a
 * save of the same execution never wipes it. Its free text (`comment`, each tag) is masked by the
 * PII policies of the execution's workflow before it is kept, as the rest of the record is.
 */

/** The DTO a refused request names. */
const REQUEST = "ExecutionFeedbackRequest";

/** The fields of an `ExecutionFeedbackRequest`; any other is refused. */
const FIELDS: ReadonlySet<string> = new Set([
  "tenantId",
  "executionId",
  "score",
  "kind",
  "tags",
  "comment",
  "outcome",
]);

/** The longest a label (`kind`, `outcome`) is, and the characters it may have: a label is no free text. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 64;
const MAX_COMMENT_LENGTH = 4000;

const LABEL_REASON = "a label of up to 64 letters, digits, dots, underscores and hyphens";

/** The reason a request's tags are not valid; none when they are. */
function tagsReasonOf(tags: ExecutionFeedbackRequest["tags"]): string | undefined {
  if (tags === undefined) return undefined;
  const isValid =
    Array.isArray(tags) &&
    tags.length <= MAX_TAGS &&
    tags.every((tag) => typeof tag === "string" && tag !== "" && tag.length <= MAX_TAG_LENGTH);
  return isValid
    ? undefined
    : `at most ${String(MAX_TAGS)} non-empty texts of up to ${String(MAX_TAG_LENGTH)} characters`;
}

/** The reason a label (`kind`, `outcome`) is not valid; none when it is. */
const labelReasonOf = (label: unknown, isRequired: boolean): string | undefined =>
  (label === undefined && !isRequired) || (typeof label === "string" && LABEL.test(label))
    ? undefined
    : LABEL_REASON;

/** The reason the comment is not valid; none when it is. */
const commentReasonOf = (comment: unknown): string | undefined =>
  comment === undefined || (typeof comment === "string" && comment.length <= MAX_COMMENT_LENGTH)
    ? undefined
    : `a text of up to ${String(MAX_COMMENT_LENGTH)} characters`;

/** The reason a score or an id is not valid; none when it is. */
const coreReasonsOf = (
  request: ExecutionFeedbackRequest,
): readonly (readonly [string, string | undefined])[] => [
  [
    "executionId",
    typeof request.executionId === "string" && request.executionId !== ""
      ? undefined
      : "the id of the execution: a non-empty text",
  ],
  [
    "score",
    Number.isFinite(request.score) && request.score >= -1 && request.score <= 1
      ? undefined
      : "a number from -1 (bad) to 1 (good)",
  ],
];

/** The reason each field of a request is not valid (by field); none for a valid one. */
const reasonsOf = (
  request: ExecutionFeedbackRequest,
): readonly (readonly [string, string | undefined])[] => [
  ...coreReasonsOf(request),
  ["kind", labelReasonOf(request.kind, true)],
  ["outcome", labelReasonOf(request.outcome, false)],
  ["tags", tagsReasonOf(request.tags)],
  ["comment", commentReasonOf(request.comment)],
];

/** What is wrong with a request, one issue per field; none when it is valid. */
const issuesOf = (request: ExecutionFeedbackRequest): readonly DtoIssue[] =>
  reasonsOf(request).flatMap(([path, reason]) => (reason === undefined ? [] : [{ path, reason }]));

/** The free text of an entry masked by every mask in turn (fail closed when the workflow is not known). */
async function maskedText(
  masks: readonly ObservabilityMask[],
  text: { readonly comment: string | undefined; readonly tags: readonly string[] },
): Promise<{ readonly comment: string | undefined; readonly tags: readonly string[] }> {
  let shown = text;
  for (const mask of masks) shown = (await mask.value(shown)) as typeof text;
  return shown;
}

/** The masks of the workflow that ran an execution; of every workflow when none is found by its name. */
function masksOf(workflows: readonly BuiltApp[], name: string): readonly ObservabilityMask[] {
  const own = workflows.find((workflow) => workflow.deps.config.name === name);
  const chosen = own === undefined ? workflows : [own];
  return chosen.map((workflow) => workflow.deps.pii?.observability ?? NO_OBSERVABILITY_MASK);
}

/** What `app.recordFeedback` needs of its instance. */
export interface FeedbackSources {
  readonly history: ExecutionHistoryRepository;
  readonly workflows: readonly BuiltApp[];
}

/**
 * `app.recordFeedback(request)`: `true` when the feedback was appended; `false` when the history
 * holds no execution of that tenant and id. `[history.not-configured]` when no workflow of the
 * application keeps a history (`retention.executionRecords` unset, or every `historyTtl` is `Ttl.None`).
 */
export async function recordFeedbackIn(
  sources: FeedbackSources,
  request: ExecutionFeedbackRequest,
): Promise<boolean> {
  refuseUnknownFields(REQUEST, request, FIELDS);
  const issues = issuesOf(request);
  if (issues.length > 0) throw invalidDto({ dto: REQUEST, issues });
  const { history, workflows } = sources;
  // the history's clock: the one that stamps its records
  const keeper = workflows
    .map((workflow) => workflow.deps.executionHistory)
    .find((one) => one !== undefined);
  if (keeper === undefined)
    throw new HistoryError.NotConfigured({
      help: "keep the history: set @Application({ retention: { executionRecords } }) and a @Workflow({ historyTtl }) other than Ttl.None",
    });
  const tenantId = request.tenantId ?? DEFAULT_TENANT_ID;
  return tenantRead(tenantId, async () => {
    const found = await history.findByTenantIdAndExecutionId(tenantId, request.executionId);
    if (found === undefined) return false;
    const masked = await maskedText(masksOf(workflows, found.workflow.name), {
      comment: request.comment,
      tags: request.tags ?? [],
    });
    const entry: ExecutionFeedbackEntry = {
      recordedAt: keeper.clock.now().toISOString(),
      score: request.score,
      kind: request.kind,
      tags: masked.tags,
      ...(masked.comment === undefined ? {} : { comment: masked.comment }),
      ...(request.outcome === undefined ? {} : { outcome: request.outcome }),
    };
    const appended = await history.appendFeedback(tenantId, request.executionId, entry);
    if (appended) await reflectFeedback(workflows, found, entry);
    return appended;
  });
}

/** Hands a feedback that was kept to the reflection recorder (#1664), which writes in the background: it neither fails nor delays the feedback. */
async function reflectFeedback(
  workflows: readonly BuiltApp[],
  found: ExecutionHistoryRecord,
  entry: ExecutionFeedbackEntry,
): Promise<void> {
  const own = workflows.find((workflow) => workflow.deps.config.name === found.workflow.name);
  const reflection = own?.deps.reflection;
  if (own === undefined || reflection === undefined) return;
  const { tenantId, threadId, executionId } = found;
  try {
    const { identityOf, ownerFactsOf } = await lazyLoad(import("../app/reflection-hook.js"));
    const { isPreviewWithinHistory } = await lazyLoad(import("../reflection/anomaly-sample.js"));
    const { factsOfRecord } = await lazyLoad(import("../reflection/record-facts.js"));
    const { boundedPreviewJson, sealedPreviewOf } = await lazyLoad(
      import("../reflection/preview-seal.js"),
    );
    const facts = factsOfRecord(found, identityOf(own.deps));
    const recordedAt = new Date(entry.recordedAt);
    const keepPreview =
      own.deps.executionHistory !== undefined &&
      reflection.settings.anomalyReservoirPerBucket > 0 &&
      isPreviewWithinHistory(facts.workflow, facts.endedAt, recordedAt, reflection.settings);
    const maskedPreviewPayload = keepPreview
      ? sealedPreviewOf(
          own.deps.steering.seal,
          { tenantId, executionId },
          boundedPreviewJson(
            "output" in found
              ? { input: found.input, output: found.output }
              : { input: found.input },
          ),
        )
      : null;
    reflection.recordFeedback(
      { ...facts, maskedPreviewPayload },
      { recordedAt, score: entry.score },
      () => ownerFactsOf(own.deps, { workflow: found.workflow.name, tenantId, threadId }),
    );
  } catch {
    // the feedback is kept: a caller told of a failure here would send it twice
    const text = `the rollup of a feedback on execution ${executionId} could not be made`;
    own.deps.log.warn("reflection.failed", text, { executionId, tenantId });
  }
}

/** `app.recordFeedback` of an instance over its history store and workflows. */
export const feedbackCallOf = (sources: FeedbackSources): Pick<AnyTenantApp, "recordFeedback"> => ({
  recordFeedback: async (request) => recordFeedbackIn(sources, request),
});
