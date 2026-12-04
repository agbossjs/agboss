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
}

/** What the checks of the records share: the input, the order the records were signed in, and every record in that order. */
export interface IntentCheckContext {
  readonly input: IntentCheckInput;
  readonly at: (record: VerifiedRecord) => number;
  readonly all: readonly VerifiedRecord[];
}
