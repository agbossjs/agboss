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
    /** The nodes it covers; omitted means every node of the workflow. Non-empty when present (#1589). */
    readonly nodes?: readonly string[];
    /** The exact cases it covers (`<suite>/<case>` or `case:<suite>/<case>`); omitted means every case matching `cohorts` and `nodes`. Non-empty when present (#1589). */
    readonly cases?: readonly string[];
  };
  readonly evidence?: readonly IntentEvidence[];
  /** The id of the intent change of this workflow this one replaces. */
  readonly supersedes?: string;
}

const COHORT = /^(?:\*|[A-Za-z][\w-]*:[^\s]+)$/u;
/** A case reference of `scope.cases`: `<suite>/<case>`, with `case:` in front or not; a bare case name is refused so no suite is ambiguous (#1589). */
const CASE_REF = /^(?:case:)?[a-z0-9][a-z0-9-]*\/[^\s/]+$/u;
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
    cases: z.array(z.string().regex(CASE_REF)).max(500).optional(),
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

/** The item id of a case a `scope.cases` entry names: `case:<suite>/<case>` whether it was written with `case:` or not. */
export const normalizeCaseItemId = (ref: string): string =>
  ref.startsWith("case:") ? ref : `case:${ref}`;

/** The entries named more than once, each once. */
const repeatedOf = (entries: readonly string[]): readonly string[] => [
  ...new Set(entries.filter((one, at) => entries.indexOf(one) !== at)),
];

/** The problems of an intent change's scope that make it unusable: none for a draft that is still being written. */
export function scopeProblemsOf(intent: IntentChange): readonly string[] {
  const named = intent.scope.cohorts.filter(isInvariantCohort);
  const { nodes, cases } = intent.scope;
  return [
    ...(intent.scope.cohorts.length === 0 ? ["its scope names no cohort"] : []),
    ...named.map(
      (one) =>
        `its scope names ${one}, an invariant: no evaluation outcome relaxes Path Scope, compensation, budgets, tenancy or PII`,
    ),
    ...(nodes?.length === 0
      ? [
          "its scope.nodes is empty: omit nodes to cover every node of the workflow, or name at least one",
        ]
      : []),
    ...(cases?.length === 0
      ? ["its scope.cases is empty: omit cases to cover every matching case, or name at least one"]
      : []),
    ...repeatedOf(nodes ?? []).map((one) => `its scope.nodes names ${one} more than once`),
    ...repeatedOf((cases ?? []).map(normalizeCaseItemId)).map(
      (one) => `its scope.cases names ${one} more than once`,
    ),
  ];
}

/** What an item is, for the scope of an intent change (#1589): what it was when the base signed it. */
export interface IntentTarget {
  /** The ledger item id: `case:<suite>/<case>` or `suite-policy:<suite>`. */
  readonly itemId?: string;
  /** The cohorts of the item when it was signed (`["*"]` when unrecorded). */
  readonly cohorts: readonly string[];
  /** The nodes of the item when it was signed; `undefined` when nobody recorded them and they cannot be resolved. */
  readonly nodes?: readonly string[] | undefined;
  /** For a `suite-policy:<suite>`: every active `case:<suite>/<case>` of the suite. */
  readonly suiteCaseIds?: readonly string[] | undefined;
}

const isSuitePolicy = (target: IntentTarget): boolean =>
  target.itemId?.startsWith("suite-policy:") === true;

/** What of an intent change's scope misses an item: the dimension, and why in words. */
export interface IntentMiss {
  readonly dimension: "invariant" | "cohorts" | "nodes" | "cases";
  readonly why: string;
}

/** Which dimension of the scope misses the target; none when the scope covers it. */
export function intentMissOf(intent: IntentChange, target: IntentTarget): IntentMiss | undefined {
  const { cohorts, nodes, cases } = intent.scope;
  const id = target.itemId ?? "the item";
  if (target.cohorts.some(isInvariantCohort))
    return {
      dimension: "invariant",
      why: `${id} guards an invariant: no intent change covers an invariant`,
    };
  if (!cohorts.some((one) => one === ALL_COHORT || target.cohorts.includes(one)))
    return {
      dimension: "cohorts",
      why: `(${cohorts.join(", ")}) does not cover the cohorts it had when it was approved (${[...new Set(target.cohorts)].join(", ")})`,
    };
  if (nodes !== undefined) {
    const own = target.nodes;
    if (own === undefined || own.length === 0)
      return {
        dimension: "nodes",
        why: `names nodes (${nodes.join(", ")}) and cannot be checked: the nodes the item ran when it was approved are not recorded and cannot be read from the base`,
      };
    const inside = isSuitePolicy(target)
      ? own.every((one) => nodes.includes(one))
      : own.some((one) => nodes.includes(one));
    if (!inside)
      return {
        dimension: "nodes",
        why: `names nodes (${nodes.join(", ")}), which do not cover the nodes it ran when it was approved (${own.join(", ")})`,
      };
  }
  if (cases === undefined) return undefined;
  const allowed = new Set(cases.map(normalizeCaseItemId));
  const named = `names cases (${[...allowed].join(", ")}), which`;
  if (target.itemId?.startsWith("case:") === true)
    return allowed.has(target.itemId)
      ? undefined
      : { dimension: "cases", why: `${named} do not include ${target.itemId}` };
  if (isSuitePolicy(target)) {
    const all = target.suiteCaseIds;
    return all !== undefined && all.length > 0 && all.every((one) => allowed.has(one))
      ? undefined
      : {
          dimension: "cases",
          why: `${named} do not include every active case of the suite, which retiring ${id} covers`,
        };
  }
  return { dimension: "cases", why: `${named} cover cases only: ${id} is no case` };
}

/** Why an intent change does not cover an item, in words; none when it does. */
export const whyIntentDoesNotCover = (
  intent: IntentChange,
  target: IntentTarget,
): string | undefined => intentMissOf(intent, target)?.why;

/**
 * Whether an intent change covers an item (#1449, #1589): the cohorts it had, the nodes it ran and the case it is.
 * A bare list of cohorts is the cohort-only shorthand of `{ cohorts }`.
 */
export function intentCovers(
  intent: IntentChange,
  target: readonly string[] | IntentTarget,
): boolean {
  const asTarget: IntentTarget = Array.isArray(target)
    ? { cohorts: target as readonly string[] }
    : (target as IntentTarget);
  return whyIntentDoesNotCover(intent, asTarget) === undefined;
}
