import type { VerifiedLedger, VerifiedRecord } from "../../trust/ledger.js";
import type { IntentChange } from "./intent-change.js";

/** An intent change as it is now: its content and the hash of its surface. */
export interface CurrentIntent {
  readonly intent: IntentChange;
  readonly hash: string;
}

/** What the check reads. */
export interface IntentCheckInput {
  readonly ledger: VerifiedLedger;
  /** The intent change files that read, by item id. */
  readonly intents: ReadonlyMap<string, CurrentIntent>;
  /**
   * The nodes of a suite by `suite-policy:<suite>` (or of an item by its id), read statically from the base, for the
   * records signed before `0.1.4` that carry no `nodes` (#1589).
   */
  readonly fallbackNodes?: ReadonlyMap<string, readonly string[]> | undefined;
}

/** What the checks of the records share: the input, the order the records were signed in, and every record in that order. */
export interface IntentCheckContext {
  readonly input: IntentCheckInput;
  readonly at: (record: VerifiedRecord) => number;
  readonly all: readonly VerifiedRecord[];
}
