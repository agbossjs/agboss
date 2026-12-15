import { parse } from "yaml";
import { z } from "zod";
import { surfaceOf, SurfaceKind, itemIdOf, type Surface } from "../../trust/surface.js";
import { ALL_COHORT } from "../suite/cohorts.js";

/**
 * An intent change (#1449): one shift of what the task means, for some cohorts — what changes in plain
 * words, its scope, its evidence, what it supersedes. One YAML file per change under
 * `eval-suites/intent-changes/<workflow>/<id>.intent.yaml`; it has no `status`: it is a draft until an approver
 * signs it in the ledger (#1467), like any protected item, and a signed one is never edited — a later change of
 * meaning is a new file with `supersedes`, so the chain of a workflow is the history of what the task means.
 */

/** The folder of the intent changes, under the project's root. */
export const INTENT_CHANGES_DIR = "eval-suites/intent-changes";

/** The suffix of an intent change's file. */
export const INTENT_FILE_SUFFIX = ".intent.yaml";

/** What a mining run found: a cluster and its pseudonymized executions — never raw text. A file that names no `kind` is this one. */
export interface MineTracesEvidence {
  readonly kind?: "mine-traces";
  readonly mineRunId: string;
  readonly clusterId: string;
  readonly executionIds: readonly string[];
  readonly summary: string;
}

/** What a person answered when `agboss eval triage` asked about failed approved cases (#1558): ids and closed answers, never raw text. */
export interface TriageIntentEvidence {
  readonly kind: "eval-triage";
  readonly runId: string;
  readonly clusterId: string;
  readonly caseIds: readonly string[];
  readonly answers: {
    readonly ruleChanged: "yes";
    readonly cohorts: readonly string[];
    readonly newBehaviourWanted: "yes";
  };
  readonly summary: string;
}

/** What an intent change rests on: a mining run and cluster, or a person's triage answers. */
export type IntentEvidence = MineTracesEvidence | TriageIntentEvidence;

/** One intent change as its file says it. */
export interface IntentChange {
  readonly id: string;
  readonly workflow: string;
  /** What changes, readable by a judge and a reviewer. */
  readonly statement: string;
  readonly scope: {
    /** The cohorts it covers (`<dimension>:<value>`; `*` is the whole suite). */
    readonly cohorts: readonly string[];
    /** The nodes it covers; none named means every node of the workflow. */
    readonly nodes?: readonly string[];
  };
  readonly evidence?: readonly IntentEvidence[];
  /** The id of the intent change of this workflow this one replaces. */
  readonly supersedes?: string;
}

const COHORT = /^(?:\*|[A-Za-z][\w-]*:[^\s]+)$/u;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

const MineEvidenceSchema = z.strictObject({
  kind: z.literal("mine-traces").optional(),
  mineRunId: z.string().min(1).max(200),
  clusterId: z.string().min(1).max(200),
  executionIds: z.array(z.string().min(1).max(200)).max(50),
  summary: z.string().max(500),
});

const TriageEvidenceSchema = z.strictObject({
  kind: z.literal("eval-triage"),
  runId: z.string().min(1).max(200),
  clusterId: z.string().min(1).max(200),
  caseIds: z.array(z.string().min(1).max(300)).min(1).max(500),
  answers: z.strictObject({
    ruleChanged: z.literal("yes"),
    cohorts: z.array(z.string().regex(COHORT)).min(1).max(64),
    newBehaviourWanted: z.literal("yes"),
  }),
  summary: z.string().max(500),
});

/** One piece of evidence by its `kind` (none means mining), so a mistake is reported on the field it is in, not on the union. */
const EvidenceSchema = z
  .any()
  .superRefine((value: unknown, ctx) => {
    const kind = (value as { kind?: unknown } | null)?.kind;
    const read = (kind === "eval-triage" ? TriageEvidenceSchema : MineEvidenceSchema).safeParse(
      value,
    );
    if (read.success) return;
    for (const issue of read.error.issues)
      ctx.addIssue({
        // Stryker disable next-line StringLiteral: equivalent: zod's type requires a code that nothing reads — a reason is the issue's path and message, and the schema is not exported
        code: "custom",
        message: issue.message,
        path: issue.path,
      });
  })
  .transform((value) => value as IntentEvidence);

const IntentSchema = z.strictObject({
  id: z.string().regex(SLUG),
  workflow: z.string().min(1),
  statement: z.string().trim().min(1).max(2000),
  scope: z.strictObject({
    cohorts: z.array(z.string().regex(COHORT)).max(64),
    nodes: z.array(z.string().min(1)).max(64).optional(),
  }),
  evidence: z.array(EvidenceSchema).max(50).optional(),
  supersedes: z.string().regex(SLUG).optional(),
});

/** The item id of an intent change. */
export const intentItemIdOf = (intent: Pick<IntentChange, "workflow" | "id">): string =>
  itemIdOf.intentChange(intent.workflow, intent.id);

/** What a file says, or why it is not an intent change. */
export type ParsedIntent =
  | { readonly ok: true; readonly intent: IntentChange }
  | { readonly ok: false; readonly reason: string };

/** Reads one intent change's file; `workflow` and `id` must be the folder and the file's name. */
export function parseIntentChange(
  text: string,
  where: { readonly workflow: string; readonly id: string },
): ParsedIntent {
  let value: unknown;
  try {
    value = parse(text, { schema: "core" }) as unknown;
  } catch (error) {
    return { ok: false, reason: `is not YAML (${(error as Error).name})` };
  }
  const read = IntentSchema.safeParse(value);
  if (!read.success)
    return {
      ok: false,
      reason: `does not fit the intent change shape: ${read.error.issues
        .map((one) => `${one.path.join(".") || "(file)"} ${one.message}`)
        .join("; ")}`,
    };
  const intent = read.data;
  if (intent.workflow !== where.workflow || intent.id !== where.id)
    return {
      ok: false,
      reason: `names ${intent.workflow}/${intent.id} but lies at ${where.workflow}/${where.id}${INTENT_FILE_SUFFIX}: the folder is the workflow and the file name is the id`,
    };
  return { ok: true, intent };
}

/** The surface of an intent change: everything its file says, so editing a signed one makes it stale. */
export function intentSurfaceOf(intent: IntentChange): Surface {
  return surfaceOf(SurfaceKind.IntentChange, intentItemIdOf(intent), {
    workflow: intent.workflow,
    statement: intent.statement,
    scope: intent.scope,
    evidence: intent.evidence,
    supersedes: intent.supersedes,
  });
}

/** The dimensions whose rules no evaluation outcome may relax: an intent change never names one of them. */
const INVARIANT_DIMENSIONS = [
  "invariant",
  "security",
  "path-scope",
  "compensation",
  "budget",
  "tenancy",
  "pii",
] as const;

/** Whether a cohort id names an invariant: `invariant:true`, `security:…`, `tag:security`, `tag:invariant`, … */
export function isInvariantCohort(cohort: string): boolean {
  const [dimension, ...rest] = cohort.split(":");
  const named = dimension === "tag" ? rest[0] : dimension;
  return INVARIANT_DIMENSIONS.some((one) => one === named?.toLowerCase());
}

/** The problems of an intent change's scope that make it unusable: none for a draft that is still being written. */
export function scopeProblemsOf(intent: IntentChange): readonly string[] {
  const named = intent.scope.cohorts.filter(isInvariantCohort);
  return [
    ...(intent.scope.cohorts.length === 0 ? ["its scope names no cohort"] : []),
    ...named.map(
      (one) =>
        `its scope names ${one}, an invariant: no evaluation outcome relaxes Path Scope, compensation, budgets, tenancy or PII`,
    ),
  ];
}

/**
 * Whether an intent change covers a case whose cohorts were `cohorts`: it names `*`, or one of the case's own
 * cohorts (every case is in `*`, which only an intent change for the whole suite names).
 */
export function intentCovers(intent: IntentChange, cohorts: readonly string[]): boolean {
  if (cohorts.some(isInvariantCohort)) return false;
  return intent.scope.cohorts.some((one) => one === ALL_COHORT || cohorts.includes(one));
}
