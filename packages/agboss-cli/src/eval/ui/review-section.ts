import { element, type HtmlElement } from "../html/html.js";
import { factsOf, sectionOf } from "../html/sections.js";

/**
 * What `agboss eval ui` shows of the approval ledger (#870, #1467): how many items are draft, approved,
 * stale or retired, and what waits for a signature — read from the ledger when the server started. The
 * page signs nothing: a signature is `agboss eval approve` with a key, in a terminal.
 */

/** The lifecycle of the items of the project, derived from the ledger, and what waits. */
export interface ReviewSummary {
  /** Items by state: draft, approved, stale, retired (and orphaned, forked). */
  readonly states: Readonly<Record<string, number>>;
  /** The oldest approval among the waiting items that had one. */
  readonly since: string | null;
  readonly waiting: readonly { readonly itemId: string; readonly state: string }[];
  /** The command a person signs what waits with. */
  readonly signWith: string;
  /** What the reader should know of the ledger: signing is not set up. */
  readonly note?: string;
  /** Why the ledger could not be read, when it could not. */
  readonly problem?: string;
}

const SHOWN = ["draft", "approved", "stale", "retired", "orphaned", "forked"] as const;

/** The section: the states, and the items that wait. */
export function reviewSectionOf(review: ReviewSummary): HtmlElement {
  if (review.problem !== undefined)
    return sectionOf("review", "Approval", [
      element("p", { class: "muted" }, [`The approval ledger is not shown: ${review.problem}`]),
    ]);
  const waiting = review.waiting;
  return sectionOf("review", "Approval", [
    review.note === undefined ? false : element("p", { class: "muted" }, [review.note]),
    factsOf(
      SHOWN.map((state): readonly [string, string] => [state, String(review.states[state] ?? 0)]),
    ),
    waiting.length === 0
      ? element("p", { class: "muted" }, ["Nothing waits for a signature."])
      : element("div", {}, [
          element("p", {}, [
            `${String(waiting.length)} waiting for a signature${review.since === null ? "" : `, the oldest approval from ${review.since}`}. A person signs them in a terminal: `,
            element("code", {}, [review.signWith]),
          ]),
          element(
            "ul",
            {},
            waiting.map((one) =>
              element("li", {}, [element("code", {}, [one.itemId]), ` — ${one.state}`]),
            ),
          ),
        ]),
  ]);
}
