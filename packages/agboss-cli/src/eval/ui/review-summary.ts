import { waitingOf } from "@agboss/core/internal";
import type { CommandContext } from "../../cli/context.js";
import { analyse } from "../approve-analysis.js";
import { statesOf } from "../review-cli.js";
import type { ReviewSummary } from "./review-section.js";

/** The most waiting items the page lists: the rest are counted and `agboss eval review --list` pages through them. */
const SHOWN_WAITING = 50;

/**
 * The lifecycle of the project's items for the UI's page (#870): the ledger read once, when the server
 * starts. A project the UI cannot read (no application, a ledger that does not verify) is said on the
 * page with its reason instead of left out: the page must not look like "nothing waits".
 */
export async function reviewSummaryOf(context: CommandContext): Promise<ReviewSummary> {
  try {
    const found = await analyse(context);
    const waiting = waitingOf(found.statuses, found.surfaces);
    return {
      states: statesOf(found.statuses),
      since: waiting.flatMap((one) => one.since ?? []).sort()[0] ?? null,
      waiting: waiting
        .slice(0, SHOWN_WAITING)
        .map((one) => ({ itemId: one.itemId, state: one.state })),
      signWith:
        "agboss eval review --list --json, then agboss eval approve --item <id> --key <your key>",
      ...(found.trust.registry === undefined
        ? { note: "signing is not initialized (agboss signers init): nothing is approved yet" }
        : {}),
    };
  } catch (error) {
    return {
      states: {},
      since: null,
      waiting: [],
      signWith: "",
      problem: error instanceof Error ? error.message : "unreadable",
    };
  }
}
