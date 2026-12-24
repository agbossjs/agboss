import { FailureAttribution } from "@agboss/core/internal";
import { shellWordOf } from "./shell-quote.js";
import type { GateFailedCaseVerdict, GateProblemSummary } from "./gate-summary-types.js";

/** The commands a failed gate points at (#1629): every value of the project is one shell word, a placeholder stays as typed. */

/** What a person fills in: the signer's key. */
const KEY = "<your-key>";

const reportOf = (suite: string): string => shellWordOf(`.agboss/eval/${suite}.run.json`);

type CaseFacts = Pick<
  GateFailedCaseVerdict,
  "suite" | "attribution" | "isInvariant" | "suspectedDraftIds" | "unreliableJudge"
>;

/** What to do next about one failed case, by what is said to have failed it. */
export function caseNextCommandOf(found: CaseFacts): string {
  const suite = shellWordOf(found.suite);
  const rerun = `npx agboss eval run --suite ${suite} --report ${reportOf(found.suite)}`;
  switch (found.attribution) {
    case FailureAttribution.JudgeUnreliable:
      return `npx agboss eval calibrate ${found.unreliableJudge === undefined ? "" : `--judge ${shellWordOf(found.unreliableJudge)} `}--report ${reportOf(found.suite)}`;
    case FailureAttribution.SuspectedProviderDrift:
      return `npx agboss eval run --suite ${suite} --mode stability`;
    case FailureAttribution.Inconclusive:
      return `npx agboss eval run --suite ${suite} --mode stability --runs 5`;
    case FailureAttribution.UnsignedRewrite:
      return `npx agboss eval triage --report ${reportOf(found.suite)}`;
    case FailureAttribution.RegressionDetected:
      return regressionOf(found);
    default:
      // the simulator, a rewritten expectation judged like any case, or no attribution at all (Day 0)
      return rerun;
  }
}

function regressionOf(found: CaseFacts): string {
  if (found.isInvariant) return "fix the regression: an invariant case is never re-signed";
  const [draft] = found.suspectedDraftIds ?? [];
  if (draft !== undefined)
    return `npx agboss eval approve --key ${KEY} --item ${shellWordOf(draft)} # a draft nobody signed: fix the regression or sign the intent first`;
  return `npx agboss eval triage --report ${reportOf(found.suite)}`;
}

const approveOf = (item: string): string => `npx agboss eval approve --key ${KEY} --item ${item}`;

/** The item and the intent change a finding names, each as one shell word. */
interface FindingWords {
  readonly item?: string;
  readonly intent?: string;
}

/** An approval that is missing, stale or forked: the list to review, and the item to sign when the finding names it. */
const unsignedCommandsOf = ({ item }: FindingWords): readonly string[] => [
  `npx agboss eval review --list`,
  ...(item === undefined ? [] : [approveOf(item)]),
];

const orphanedCommandsOf = ({ item }: FindingWords): readonly string[] | undefined =>
  item === undefined
    ? undefined
    : [`npx agboss eval deprecate ${item} --reason <why> --key ${KEY}`];

const intentRequiredCommandsOf = ({ item }: FindingWords): readonly string[] | undefined =>
  item === undefined
    ? undefined
    : [`npx agboss eval triage --report <run.json>`, `${approveOf(item)} --intent <workflow>/<id>`];

/** The intent change is signed first, then the item that waits for it. */
const intentFirstCommandsOf = ({ item, intent }: FindingWords): readonly string[] | undefined =>
  intent === undefined
    ? undefined
    : [approveOf(intent), ...(item === undefined || item === intent ? [] : [approveOf(item)])];

/** What settles a finding, by its code; `undefined` when the finding does not name what the command needs. */
const COMMANDS_OF: ReadonlyMap<string, (words: FindingWords) => readonly string[] | undefined> =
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

const wordOf = (id: string | undefined): string | undefined =>
  id === undefined ? undefined : shellWordOf(id);

/** The commands that settle one finding of the gate's approvals, in order. */
export function problemNextCommandsOf(problem: GateProblemSummary): readonly string[] {
  const words = { item: wordOf(problem.itemId), intent: wordOf(problem.intentId) };
  return (
    COMMANDS_OF.get(problem.code)?.(words) ?? [`npx agboss explain ${shellWordOf(problem.code)}`]
  );
}
