import { isInvariantCohort, type TriageChoice, type TriagePlan } from "@agboss/core/internal";
import { CliError, usageError } from "../cli/errors.js";

/**
 * A person's answers read against the plan they answer (#1558): the file an agent writes is untrusted input, so
 * every key is checked, an answer binds to exactly the plan it was given for, and none can reach an invariant.
 */

/** The command, as errors name it. */
const command = (): string => "eval triage";
const choices = (): readonly string[] => ["yes", "no", "not-sure"];

/** What one cluster's answers decide. */
export type ClusterDecision =
  | { readonly kind: "split" }
  | { readonly kind: "regression"; readonly why: "no-rule-changed" | "new-behaviour-not-wanted" }
  | { readonly kind: "undecided"; readonly why: string }
  | {
      readonly kind: "intent-change";
      readonly cohorts: readonly string[];
      readonly statement: string;
    };

/** The most a statement may say (an intent change's own limit). */
export const STATEMENT_MAX = 2000;

const invalid = (message: string): CliError =>
  usageError(command(), "usage.option-value", `--answers: ${message}`);

/** The refusal of an answer that reaches an invariant: no evaluation outcome relaxes one. */
export const invariantForbidden = (what: string): CliError =>
  new CliError(
    "usage",
    "eval.triage-invariant-forbidden",
    `agboss ${command()}: ${what}: an invariant is a regression whatever is answered, and no intent change names one`,
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const choiceOf = (value: unknown, key: string, where: string): TriageChoice => {
  if (!choices().includes(value as string))
    throw invalid(`${where}: ${key} is one of yes, no, not-sure`);
  return value as TriageChoice;
};

/** The cohorts an answer names: a non-empty list, never an invariant, only ones the plan offered. */
function cohortsOf(
  entry: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
): readonly string[] {
  const cohorts = entry.cohorts;
  if (
    !Array.isArray(cohorts) ||
    cohorts.length === 0 ||
    cohorts.some((one) => typeof one !== "string")
  )
    throw invalid(`${where}: cohorts is the list of cohorts the rule changed for`);
  const named = [...new Set(cohorts as string[])].sort();
  const forbidden = named.find(isInvariantCohort);
  if (forbidden !== undefined) throw invariantForbidden(`${where} names the cohort ${forbidden}`);
  const outside = named.find((one) => !allowed.has(one));
  if (outside !== undefined)
    throw invalid(`${where}: ${outside} is not one of the cohorts offered`);
  return named;
}

/** The person's statement of what changes: never made up, so never empty. */
function statementOf(entry: Record<string, unknown>, where: string): string {
  const statement = typeof entry.statement === "string" ? entry.statement.trim() : "";
  if (statement === "" || statement.length > STATEMENT_MAX)
    throw invalid(
      `${where}: an intent change needs the person's statement of what changes, 1 to ${String(STATEMENT_MAX)} characters`,
    );
  return statement;
}

function intentOf(
  entry: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
): ClusterDecision {
  const cohorts = cohortsOf(entry, allowed, where);
  const wanted = choiceOf(entry.newBehaviourWanted, "newBehaviourWanted", where);
  if (wanted === "no") return { kind: "regression", why: "new-behaviour-not-wanted" };
  if (wanted === "not-sure") return { kind: "undecided", why: "new-behaviour-not-sure" };
  return { kind: "intent-change", cohorts, statement: statementOf(entry, where) };
}

function decisionOf(
  entry: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
): ClusterDecision {
  if (entry.decision === "split") return { kind: "split" };
  const changed = choiceOf(entry.ruleChanged, "ruleChanged", where);
  if (changed === "no") return { kind: "regression", why: "no-rule-changed" };
  if (changed === "not-sure") return { kind: "undecided", why: "rule-not-sure" };
  return intentOf(entry, allowed, where);
}

/** The answers as a list of records, for the plan they were given for. */
function entriesOf(plan: TriagePlan, answers: unknown): readonly Record<string, unknown>[] {
  if (!isRecord(answers)) throw invalid("expected an object { planHash, clusters: [...] }");
  if (typeof answers.planHash !== "string" || !Array.isArray(answers.clusters))
    throw invalid("expected { planHash, clusters: [...] } as the plan wrote it");
  if (answers.planHash !== plan.planHash)
    throw new CliError(
      "usage",
      "eval.triage-stale-plan",
      `agboss ${command()}: these answers were given for another plan (the run, the cases or the drafts changed): run agboss eval triage again and answer its questions`,
    );
  return (answers.clusters as unknown[]).map((entry) => {
    if (!isRecord(entry)) throw invalid("every answer is an object");
    if (typeof entry.clusterId !== "string") throw invalid("every answer names its clusterId");
    return entry;
  });
}

/** The decision of each answered cluster, by its id; the plan's own hash must be the one answered. */
export function decisionsOf(
  plan: TriagePlan,
  answers: unknown,
): ReadonlyMap<string, ClusterDecision> {
  const entries = entriesOf(plan, answers);
  const locked = new Set(plan.buckets.regression.map((one) => one.caseId));
  const byId = new Map(plan.clusters.map((one) => [one.clusterId, one]));
  const out = new Map<string, ClusterDecision>();
  for (const entry of entries) {
    const id = entry.clusterId as string;
    if (locked.has(id)) throw invariantForbidden(`an answer targets ${id}`);
    const cluster = byId.get(id);
    if (cluster === undefined) throw invalid(`${id} is no cluster of the plan`);
    if (out.has(id)) throw invalid(`${id} is answered twice`);
    const decision = decisionOf(entry, new Set([...cluster.baseCohorts, "*"]), id);
    if (decision.kind === "split" && id.includes("~"))
      throw invalid(`${id} is one case already: it cannot be split`);
    out.set(id, decision);
  }
  return out;
}
