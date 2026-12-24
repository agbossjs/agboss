import type { CliCode } from "./cli-codes.js";

/** The failures of `agboss executions settle-outbound` (#1843). */
export const OUTBOUND_CALL_CODES: readonly CliCode[] = [
  {
    code: "outbound-call.unknown",
    kind: "usage",
    means: "the tenant has no outbound call of this id, or its data was erased",
    fix: "agboss executions pending-outbound shows the pending ones; check --tenant",
  },
  {
    code: "outbound-call.not-pending",
    kind: "conflict",
    means:
      "the call has ended: a reconciliation, another operator or an earlier try of this command was first; nothing changed",
    fix: "agboss executions audit <executionId> shows when it was settled and as what, agboss executions outbound <executionId> how it ended",
  },
  {
    code: "outbound-call.in-flight",
    kind: "conflict",
    means: "the call's attempt may still be answered: its timeout has not passed",
    fix: "wait for the timeout, then look the call up again",
  },
];
