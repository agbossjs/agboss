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

/** The commands that settle one finding of the gate's approvals, in order. */
export function problemNextCommandsOf(problem: GateProblemSummary): readonly string[] {
  const item = problem.itemId === undefined ? undefined : shellWordOf(problem.itemId);
  const intent = problem.intentId === undefined ? undefined : shellWordOf(problem.intentId);
  switch (problem.code) {
    case "eval.approval-unsigned":
    case "eval.approval-stale":
    case "eval.approval-forked":
      return item === undefined
        ? [`npx agboss eval review --list`]
        : [`npx agboss eval review --list`, `npx agboss eval approve --key ${KEY} --item ${item}`];
    case "eval.approval-orphaned":
      return item === undefined
        ? [`npx agboss explain ${problem.code}`]
        : [`npx agboss eval deprecate ${item} --reason <why> --key ${KEY}`];
    case "eval.intent-required":
      return item === undefined
        ? [`npx agboss explain ${problem.code}`]
        : [
            `npx agboss eval triage --report <run.json>`,
            `npx agboss eval approve --key ${KEY} --item ${item} --intent <workflow>/<id>`,
          ];
    case "eval.intent-not-approved":
    case "eval.intent-after-record":
    case "eval.intent-scope":
      return intent === undefined
        ? [`npx agboss explain ${problem.code}`]
        : [
            `npx agboss eval approve --key ${KEY} --item ${intent}`,
            ...(item === undefined || item === intent
              ? []
              : [`npx agboss eval approve --key ${KEY} --item ${item}`]),
          ];
    default:
      return [`npx agboss explain ${shellWordOf(problem.code)}`];
  }
}
