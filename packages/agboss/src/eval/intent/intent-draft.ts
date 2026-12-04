import { stringify } from "yaml";
import type { IntentChangeProposal } from "../mine/mine-types.js";
import { INTENT_CHANGES_DIR, INTENT_FILE_SUFFIX, type IntentChange } from "./intent-change.js";

/**
 * The draft of an intent change that `eval mine-traces` proposes (#1030, #1449): a file nobody signed, whose scope
 * is left for a person to fill — the miner knows a route, not the cohorts of users — and which names its evidence
 * by pseudonymized execution ids only. It is a draft until an approver signs it; mining never approves it.
 */

const slugOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");

/** The longest part of a route in an id: the day it was last seen is what keeps two drafts of a route apart. */
const ROUTE_ID_LENGTH = 28;

/** The intent change a proposal drafts; the id is the route and the day it was last seen. */
export function intentDraftOf(proposal: IntentChangeProposal, mineRunId: string): IntentChange {
  const day = proposal.evidence.lastSeen.slice(0, 10);
  const route = slugOf(proposal.routeSignature).slice(0, ROUTE_ID_LENGTH).replace(/-+$/u, "");
  const id = route === "" ? day : `${route}-${day}`;
  return {
    id,
    workflow: proposal.workflow,
    statement: `TODO: say in plain words what the task now means on route ${proposal.routeSignature}`,
    scope: { cohorts: [], nodes: [...proposal.route] },
    evidence: [
      {
        mineRunId,
        clusterId: `${proposal.workflow}/${proposal.routeSignature}`,
        executionIds: [...proposal.evidence.executionIds],
        summary: `${String(proposal.evidence.negativeFeedback)} negative feedback and ${String(proposal.evidence.toolApprovalCorrections)} corrections from ${proposal.evidence.firstSeen} to ${proposal.evidence.lastSeen}`,
      },
    ],
  };
}

/** Where the file of an intent change lies, under the project's root. */
export const intentPathOf = (intent: Pick<IntentChange, "workflow" | "id">): string =>
  `${INTENT_CHANGES_DIR}/${intent.workflow}/${intent.id}${INTENT_FILE_SUFFIX}`;

/** The text of the file: YAML, the keys in the order a reader meets them. */
export const intentTextOf = (intent: IntentChange): string =>
  stringify({
    id: intent.id,
    workflow: intent.workflow,
    statement: intent.statement,
    scope: intent.scope,
    ...(intent.evidence === undefined ? {} : { evidence: intent.evidence }),
    ...(intent.supersedes === undefined ? {} : { supersedes: intent.supersedes }),
  });
