import type { CheckProblem } from "./check-problems.js";
import type { GateProblemSummary } from "./gate-summary-types.js";

/**
 * The problems of a stage that stopped, as the summary may tell them (#1629): where, which rule, and — for the ledger and
 * intent rules, whose messages hold item ids and nothing the project wrote freely — which item. Any other message is never
 * read: a language rule's text quotes the source.
 */

/** A rule's code: letters, digits and the separators codes use; anything else is not a code to print. */
const SAFE_CODE = /^[A-Za-z0-9][\w.:-]*$/u;

/** A code as the summary may print it: one that reads as a code, else `unknown`. */
export const safeCodeOf = (code: string): string => (SAFE_CODE.test(code) ? code : "unknown");

/** The codes of the approvals' ledger and the intent changes (`eval.approval-*`, `eval.intent-*`, `eval.rename-*`, `eval.ledger-*`). */
const LEDGER_CODE = /^eval\.(?:approval|intent|rename|ledger)-/u;

/** An item id inside a message: `case:<suite>/<case>`, `suite-policy:…`, `judge:…`, `intent-change:<workflow>/<id>`. */
const ITEM_ID = /\b(?:case|suite-policy|judge|intent-change):[^\s,;()]*[^\s,;():.]/gu;

/** The item and the intent change a ledger rule's message names, first of each. */
function itemsOf(message: string): Pick<GateProblemSummary, "itemId" | "intentId"> {
  const ids = message.match(ITEM_ID) ?? [];
  const [itemId] = ids;
  const intentId = ids.find((one) => one.startsWith("intent-change:"));
  return {
    ...(itemId === undefined ? {} : { itemId }),
    ...(intentId === undefined ? {} : { intentId }),
  };
}

/** One problem, as the summary keeps it. */
export function problemSummaryOf(
  problem: Pick<CheckProblem, "file" | "code" | "message">,
): GateProblemSummary {
  const code = safeCodeOf(problem.code);
  return {
    file: problem.file,
    code,
    ...(LEDGER_CODE.test(code) ? itemsOf(problem.message) : {}),
  };
}

export const problemsOf = (problems: readonly CheckProblem[]): readonly GateProblemSummary[] =>
  problems.map(problemSummaryOf);
