import type { ContractCase } from "./define.js";
import { KEYSET_CASES } from "./paused-execution-keyset.cases.js";
import { LIST_CASES } from "./paused-execution-list.cases.js";
import { POLL_CASES } from "./paused-execution-polls.cases.js";
import { SCAN_CASES } from "./paused-execution-scan.cases.js";
import type { Store } from "./paused-execution-poll-data.js";

/** What a pause store reads and pages: the scans by deadline and reminder, the keysets, the listings and the due polls (#1492). */
export const SCANS_AND_POLLS_CASES: readonly ContractCase<Store>[] = [
  ...SCAN_CASES,
  ...KEYSET_CASES,
  ...LIST_CASES,
  ...POLL_CASES,
];
