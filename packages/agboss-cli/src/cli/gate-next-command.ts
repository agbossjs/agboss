import { FailureAttribution } from "@agboss/core/internal";
import { blank, commandLineOf, type CommandPart } from "./command-line.js";
import type { GateFailedCaseVerdict, GateProblemSummary } from "./gate-summary-types.js";

/** The commands a failed gate points at (#1629): every value of the project is one shell word, a placeholder stays as typed. */

/** What a person fills in: the signer's key. */
const KEY = ["key", blank("<your-key>")] as const;

/** A command of the project's own `agboss`, for a CI log. */
// Stryker disable next-line ArrayDeclaration: equivalent: every caller in this module passes parts explicitly
const npx = (command: string, parts: readonly CommandPart[] = []): string =>
  `npx ${commandLineOf(command, parts)}`;

const reportOf = (suite: string) => ["report", `.agboss/eval/${suite}.run.json`] as const;

type CaseFacts = Pick<
  GateFailedCaseVerdict,
  "suite" | "attribution" | "isInvariant" | "suspectedDraftIds" | "unreliableJudge"
>;

/** What to do next about one failed case, by what is said to have failed it. */
export function caseNextCommandOf(found: CaseFacts): string {
  const suite = ["suite", found.suite] as const;
  switch (found.attribution) {
    case FailureAttribution.JudgeUnreliable:
      return npx("eval calibrate", [["judge", found.unreliableJudge], reportOf(found.suite)]);
    case FailureAttribution.SuspectedProviderDrift:
      return npx("eval run", [suite, ["mode", "stability"]]);
    case FailureAttribution.Inconclusive:
      return npx("eval run", [suite, ["mode", "stability"], ["runs", "5"]]);
    case FailureAttribution.UnsignedRewrite:
      return npx("eval triage", [reportOf(found.suite)]);
    case FailureAttribution.RegressionDetected:
      return regressionOf(found);
    default:
      // the simulator, a rewritten expectation judged like any case, or no attribution at all (Day 0)
      return npx("eval run", [suite, reportOf(found.suite)]);
  }
}

function regressionOf(found: CaseFacts): string {
  if (found.isInvariant) return "fix the regression: an invariant case is never re-signed";
  const [draft] = found.suspectedDraftIds ?? [];
  if (draft !== undefined)
    return `${approveOf(draft)} # a draft nobody signed: fix the regression or sign the intent first`;
  return npx("eval triage", [reportOf(found.suite)]);
}

const approveOf = (item: string, more: readonly CommandPart[] = []): string =>
  npx("eval approve", [KEY, ["item", item], ...more]);

/** The item and the intent change a finding names. */
interface FindingIds {
  readonly item?: string | undefined;
  readonly intent?: string | undefined;
}

/** An approval that is missing, stale or forked: the list to review, and the item to sign when the finding names it. */
const unsignedCommandsOf = ({ item }: FindingIds): readonly string[] => [
  npx("eval review", [["list", true]]),
  ...(item === undefined ? [] : [approveOf(item)]),
];

const orphanedCommandsOf = ({ item }: FindingIds): readonly string[] | undefined =>
  item === undefined ? undefined : [npx("eval deprecate", [item, ["reason", blank("<why>")], KEY])];

const intentRequiredCommandsOf = ({ item }: FindingIds): readonly string[] | undefined =>
  item === undefined
    ? undefined
    : [
        npx("eval triage", [["report", blank("<run.json>")]]),
        approveOf(item, [["intent", blank("<workflow>/<id>")]]),
      ];

/** The intent change is signed first, then the item that waits for it. */
const intentFirstCommandsOf = ({ item, intent }: FindingIds): readonly string[] | undefined =>
  intent === undefined
    ? undefined
    : [approveOf(intent), ...(item === undefined || item === intent ? [] : [approveOf(item)])];

/** What settles a finding, by its code; `undefined` when the finding does not name what the command needs. */
const COMMANDS_OF: ReadonlyMap<string, (ids: FindingIds) => readonly string[] | undefined> =
  new Map([
    ["eval.approval-unsigned", unsignedCommandsOf],
    ["eval.approval-stale", unsignedCommandsOf],
    ["eval.approval-forked", unsignedCommandsOf],
    ["eval.approval-orphaned", orphanedCommandsOf],
    ["eval.intent-required", intentRequiredCommandsOf],
    ["eval.intent-not-approved", intentFirstCommandsOf],
    ["eval.intent-after-record", intentFirstCommandsOf],
    ["eval.intent-scope", intentFirstCommandsOf],
  ]);

/** The commands that settle one finding of the gate's approvals, in order. */
export function problemNextCommandsOf(problem: GateProblemSummary): readonly string[] {
  const ids = { item: problem.itemId, intent: problem.intentId };
  return COMMANDS_OF.get(problem.code)?.(ids) ?? [npx("explain", [problem.code])];
}
