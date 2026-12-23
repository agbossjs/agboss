import {
  CheckStatus,
  EvalCheckKind,
  type EvalCaseReport,
  type EvalCaseExpectation,
  type EvalRunReport,
} from "@agboss/core/eval";
import {
  isInvariantCohort,
  isRetirement,
  ItemState,
  type ItemStatus,
  type TriageDiff,
} from "@agboss/core/internal";
import type { Analysis } from "./approve-analysis.js";
import { baseCohortsOf, isInvariantItem, semanticItemsOf } from "./approve-intent.js";
import { draftsOf } from "./intent-attribution.js";
import type { TriageCaseFacts } from "./triage-clusters.js";

/**
 * What `agboss eval triage` reads of a run and of the project's approvals (#1558): the failed approved cases and
 * the stale ones of the run's suite, each reduced to structure — check names, route and tool names, cohort tags —
 * and the free text of the run only when `--show-text` asked for it.
 */

/** The longest free-text excerpt shown, per check. */
const EXCERPT_MAX = 200;

/** The checks that failed, in any run of the case; a run that could not end by its error code. */
export function failedChecksOf(one: EvalCaseReport): readonly string[] {
  return [
    ...new Set(
      one.runResults.flatMap((run) => [
        ...run.checks
          .filter((check) => check.status === CheckStatus.Failed)
          .map((check) => check.check),
        ...(run.error === undefined ? [] : [`error:${run.error.code}`]),
      ]),
    ),
  ].sort();
}

/** What a case expects, as names. */
const expectedOf = (expectation: EvalCaseExpectation | undefined): TriageDiff["expected"] => ({
  requiredTools: expectation?.requiredTools.map((tool) => tool.tool) ?? [],
  forbiddenTools: expectation?.forbiddenTools ?? [],
  invariantTools: expectation?.invariantTools ?? [],
  checks: expectation?.checks ?? [],
});

/** What the first failed run showed of itself: status, finish, route and tools by name. */
function observedOf(one: EvalCaseReport | undefined): TriageDiff["observed"] {
  const observed = one?.runResults.find((run) => !run.passed)?.observed;
  return {
    ...(observed === undefined ? {} : { status: observed.status }),
    ...(observed?.finish === undefined ? {} : { finish: observed.finish }),
    route: observed?.route ?? [],
    tools: observed?.tools ?? [],
  };
}

/** The reasons checks gave, clipped: free text, so only under `--show-text`. */
const excerptsOf = (one: EvalCaseReport | undefined): readonly string[] =>
  (one?.runResults ?? []).flatMap((run) =>
    run.checks.flatMap((check) =>
      check.status === CheckStatus.Failed && check.reason !== undefined
        ? [`${check.check}: ${check.reason.slice(0, EXCERPT_MAX)}`]
        : [],
    ),
  );

/** The structure of a case: what it expects, what its last failed run showed. */
function diffOf(
  one: EvalCaseReport | undefined,
  moved: readonly string[] | undefined,
  showText: boolean,
): TriageDiff {
  const excerpts = showText ? excerptsOf(one) : [];
  return {
    untrusted: false,
    failedChecks: one === undefined ? [] : failedChecksOf(one),
    expected: expectedOf(one?.expectation),
    observed: observedOf(one),
    ...(moved === undefined ? {} : { moved }),
    ...(excerpts.length === 0
      ? {}
      : { text: { untrusted: true, origin: "eval-output", excerpts } }),
  };
}

/** A failed tool invariant: the case declares one, and its tools check failed — read conservatively, never the reason's text. */
const brokeToolInvariant = (one: EvalCaseReport | undefined): boolean =>
  (one?.expectation?.invariantTools.length ?? 0) > 0 &&
  (one?.runResults ?? []).some((run) =>
    run.checks.some(
      (check) => check.kind === EvalCheckKind.Tools && check.status === CheckStatus.Failed,
    ),
  );

const isTriaged = (status: ItemStatus, failed: boolean): boolean =>
  status.state === ItemState.Stale ||
  status.state === ItemState.Forked ||
  (failed && status.state === ItemState.Approved);

/** Whether a case guards an invariant: by its signature, its cohorts, its flag or a failed tool invariant. */
const guardsInvariant = (
  heads: ReturnType<typeof liveHeadsOf>,
  cohorts: readonly string[],
  reported: EvalCaseReport | undefined,
): boolean =>
  isInvariantItem(heads, cohorts) ||
  reported?.isInvariant === true ||
  (reported?.cohorts ?? []).some(isInvariantCohort) ||
  brokeToolInvariant(reported);

const liveHeadsOf = (status: ItemStatus) =>
  status.heads.filter((one) => !isRetirement(one.entry.changeKind));

/** The unsigned drafts the run says cover the case. */
const agreeingOf = (
  reported: EvalCaseReport | undefined,
  drafts: ReadonlySet<string>,
): readonly string[] =>
  (reported?.attribution?.intentDriftSuspected?.intentChangeIds ?? []).filter((id) =>
    drafts.has(id),
  );

const cohortsOf = (
  found: Analysis,
  status: ItemStatus,
  reported: EvalCaseReport | undefined,
): readonly string[] => found.cohorts.get(status.itemId) ?? reported?.cohorts ?? ["*"];

/** One approved case, as facts. */
function factsOf(
  found: Analysis,
  report: EvalRunReport,
  status: ItemStatus,
  reported: EvalCaseReport | undefined,
  options: { readonly drafts: ReadonlySet<string>; readonly showText: boolean },
): TriageCaseFacts {
  const heads = liveHeadsOf(status);
  const cohorts = cohortsOf(found, status, reported);
  const semantic = semanticItemsOf([status], found.surfaces, found.cohorts, found.nodes)[0];
  return {
    caseId: status.itemId,
    workflow: report.workflow.name,
    node: report.target?.name ?? report.start,
    baseCohorts: heads.length === 0 ? cohorts : baseCohortsOf(heads),
    attribution: reported?.attribution?.kind,
    isInvariant: guardsInvariant(heads, cohorts, reported),
    isStructuralOnly: status.state !== ItemState.Approved && semantic === undefined,
    agreeingDraftIds: agreeingOf(reported, options.drafts),
    diff: diffOf(reported, semantic?.moves, options.showText),
  };
}

/** The approved cases of the report's suite that failed or went stale, as facts. */
export function triageFactsOf(
  found: Analysis,
  report: EvalRunReport,
  showText: boolean,
): readonly TriageCaseFacts[] {
  const prefix = `case:${report.suite}/`;
  const drafts = new Set(draftsOf(found, report.workflow.name).map((one) => one.id));
  const byName = new Map(report.cases.map((one) => [`${prefix}${one.name}`, one]));
  return found.statuses
    .filter((status) => status.itemId.startsWith(prefix))
    .filter((status) => isTriaged(status, byName.get(status.itemId)?.passHatK === false))
    .map((status) =>
      factsOf(found, report, status, byName.get(status.itemId), { drafts, showText }),
    );
}
