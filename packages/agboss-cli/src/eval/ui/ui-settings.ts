import type { EvalFailureTag } from "@agboss/core/internal";
import type { CoverageSummary } from "./coverage-section.js";
import type { DraftSource } from "./draft-case.js";
import type { ReviewSummary } from "./review-section.js";

/** What a request says, as the routes read it. */
export interface EvalUiRequest {
  readonly method: string;
  /** The request target: path and query. */
  readonly url: string;
  readonly host: string | undefined;
  readonly origin?: string | undefined;
  /** A POST's form, as sent (`application/x-www-form-urlencoded`). */
  readonly body?: string;
}

/** What the routes serve and whom. */
export interface EvalUiSettings {
  readonly folder: string;
  readonly token: string;
  readonly port: number;
  /** Where labels are written: `eval/labels`, one `<suite>.jsonl` each. */
  readonly labelsFolder: string;
  /** The taxonomy's tags; undefined without a taxonomy file (no tags offered). */
  readonly tags: readonly EvalFailureTag[] | undefined;
  /** Who labels, as the forms start. */
  readonly labeler: string;
  /** Where "save as draft" writes a run's draft: beside the suite's file (#870). */
  readonly drafts: DraftSource;
  /** The lifecycle of the project's items from the approval ledger, as the server started (#870); none without a project. */
  readonly review?: ReviewSummary;
  /** The node-by-node coverage of the project (#867), as the server started; none without a project. */
  readonly coverage?: CoverageSummary;
}
