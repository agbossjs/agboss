import type { ContractCase } from "./define.js";
import { POLL_ANSWER_CASES } from "./paused-execution-poll-answer.cases.js";
import { POLL_ACTOR_CASES } from "./paused-execution-poll-actor.cases.js";
import { POLL_SEEN_CASES } from "./paused-execution-poll-seen.cases.js";
import { POLL_CLOSE_CASES } from "./paused-execution-poll-close.cases.js";
import { POLL_SCAN_CASES } from "./paused-execution-poll.cases.js";
import { POLL_WRITE_CASES } from "./paused-execution-poll-write.cases.js";
import type { Store } from "./paused-execution-poll-data.js";

/** #1492: the poll of a pause its channel sent — scheduled, found, claimed, rescheduled, released, answered — as one group. */
export const POLL_CASES: readonly ContractCase<Store>[] = [
  ...POLL_SCAN_CASES,
  ...POLL_WRITE_CASES,
  ...POLL_ANSWER_CASES,
  ...POLL_ACTOR_CASES,
  ...POLL_SEEN_CASES,
  ...POLL_CLOSE_CASES,
];
