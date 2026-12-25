import type { PauseActor } from "../channels/pause-contexts.js";
import type {
  OutboundCallRecord,
  OutboundCallSettledAs,
} from "../infrastructure/outbound-call-record.js";
import type { TenantRequestArgs } from "./tenant-args.js";

/**
 * What `app.settleOutboundCall` takes (#1843): an operator's word on a call whose outcome nobody knew. They
 * looked it up in the other system; the framework asks nobody and sends nothing.
 */

/** One call and what became of it. */
export interface SettleOutboundCallRequest {
  /** The call: its `idempotencyKey`, as `app.pendingOutboundCallsOf` and the error show it. */
  readonly id: string;
  /**
   * `"executed"`: the other system carried it out — nothing is sent again, and the step goes on with
   * `result`, or fails with `OutboundCallError.ResultNotStored` when there is none. `"not-executed"`: it did
   * not — the step that made it fails with `OutboundCallError.NotExecuted`; another step may make the call.
   */
  readonly outcome: OutboundCallSettledAs;
  /** What the other system answered, plain JSON (at most 64 KB): only with `"executed"`; kept masked. */
  readonly result?: unknown;
  /** Who says so: kept with the call; the audit log names them by a pseudonym. */
  readonly actor: PauseActor;
  /** Why, in a few words (at most 2,000 characters): kept with the call, masked. */
  readonly reason: string;
}

/** `app.settleOutboundCall` — a member of `App`. */
export interface SettleCommands<TApp> {
  /**
   * Settles a call left pending, and gives it as it is kept from then on. Only a pending call, and exactly one
   * wins: when a reconciliation, a new attempt or another operator was first, it rejects with
   * `OutboundCallError.NotPending` and changes nothing. The same word again, by the same actor with the same outcome, reason
   * and result (its answer was lost), gives the call as it is kept; `OutboundCallError.InFlight` while its attempt may
   * still be answered (its `timeout` has not passed); `OutboundCallError.NotFound` for no such call of the
   * tenant, or an erased one. The other system is never asked. An ended execution is not started again. An
   * answer that arrives later replaces the operator's word, with an entry in the log and in the audit log.
   */
  settleOutboundCall(
    ...request: TenantRequestArgs<TApp, SettleOutboundCallRequest>
  ): Promise<OutboundCallRecord>;
}
