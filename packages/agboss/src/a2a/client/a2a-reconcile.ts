import { Part, type Task } from "@a2a-js/sdk";
import { createHash } from "node:crypto";
import type { OutboundCallLookup } from "../../app/outbound-call-types.js";
import {
  OutboundRecovery,
  Reconciliation,
  type OutboundRecovery as Recovery,
} from "../../app/outbound-recovery.js";
import type { MeshSignature } from "../../mesh/outbound-http.js";
import { stableJson } from "../../turns/index.js";
import { A2APeerKind } from "./a2a-card.js";
import type { AcceptCall, AcceptResult } from "./a2a-message.js";
import { safeTaskIdOf } from "./a2a-task-errors.js";
import { A2AClientOperation } from "./a2a-client-errors.js";
import { checkedTask } from "./a2a-task-view.js";
import { wireErrorOf } from "./a2a-wire-errors.js";
import { parsedStoredJson } from "../../infrastructure/stored-step.js";

/**
 * How a pending accept is reconciled (#809, design §4.3.1), by the peer's trust as it was when the
 * call was recorded:
 *
 * - **AGBoss peer** (its card declares `idempotencyRetention`): `notExecuted()` under
 *   `OutboundRecovery.lookupWithin` bounded by that retention — the same deterministic `messageId` is sent
 *   again and the agent's dedupe returns the same task; past it nothing is sent.
 * - **Foreign peer:** a reply to a known task is completed only when the task's history holds the
 *   reply's `messageId`; anything else is unknown — `OutboundCallError.Unreconciled`, nothing resent.
 * - **The peer's trust changed** since the intent was recorded (its card), or how the call is signed (the agent keeps a message
 *   under the signing application and tenant, #1619): unknown.
 */

/** What the intent stores of the request (masked like every outbound request). */
export interface AcceptRequest {
  readonly agent: string;
  readonly url: string;
  readonly skill: string | null;
  readonly contextId: string | null;
  readonly taskId: string | null;
  readonly parts: string;
  /** The peer's trust when the call was first made: a resend relies on it, never on today's card. */
  readonly peer: { readonly kind: A2APeerKind; readonly idempotencyRetention: number | null };
  /** How it was signed, for a call that is resent: signed otherwise, the agent would take the resend for another caller's. */
  readonly signature?: MeshSignature;
}

/** How much of a foreign task's history a reply's reconcile reads for its `messageId`. */
export const RECONCILE_HISTORY = 100;

/**
 * How an accept of unknown outcome is recovered: an AGBoss peer's declared dedupe window bounds its
 * resend (`lookupWithin`); a foreign peer's lookup never says `notExecuted()` (`permanentLookup`).
 */
export function recoveryOf(
  call: AcceptCall,
  messageIdFor: (key: string) => string,
): Recovery<AcceptResult> {
  const reconcile = (lookup: OutboundCallLookup) =>
    reconciliationOf(call, lookup, messageIdFor(lookup.idempotencyKey));
  const { peer } = call;
  return peer.kind === A2APeerKind.AGBoss
    ? OutboundRecovery.lookupWithin(peer.idempotencyRetention, reconcile)
    : OutboundRecovery.permanentLookup(reconcile);
}

/** What the intent stores of a call's request: the parts as their wire JSON, the peer's trust. */
/**
 * A part as the call's intent stores it: a `raw` file as its fingerprint only (#859 — its SHA-256,
 * size, media type and name), so a file never fills the intent past `maxPayloadSize`.
 */
function storedPartOf(part: Part): unknown {
  const { content } = part;
  if (content?.$case !== "raw") return Part.toJSON(part);
  return {
    raw: {
      sha256: createHash("sha256").update(content.value).digest("hex"),
      sizeBytes: content.value.byteLength,
    },
    mediaType: part.mediaType,
    filename: part.filename,
  };
}

export const acceptRequestOf = (call: AcceptCall): AcceptRequest => ({
  agent: call.agent,
  url: call.url,
  skill: call.skill ?? null,
  contextId: call.contextId ?? null,
  taskId: call.taskId ?? null,
  parts: JSON.stringify(call.parts.map(storedPartOf)),
  peer: { kind: call.peer.kind, idempotencyRetention: call.peer.idempotencyRetention ?? null },
  ...(call.signature === undefined ? {} : { signature: call.signature }),
});

/**
 * What identifies a call in its stored request — the agent, its URL, the skill, the task a reply
 * continues, the peer's trust, the signature — never its parts (masked as stored, so they differ from the call's).
 */
const identityOf = (request: object): readonly unknown[] =>
  ["agent", "url", "skill", "taskId", "peer", "signature"].map(
    (field): unknown => (Reflect.get(request, field) as unknown) ?? null,
  );

/** The identity a stored request names (its JSON, as stored); none for one that is no object. */
function storedIdentityOf(storedRequest: string): unknown {
  const stored = parsedStoredJson({ what: "a2a call request", text: storedRequest });
  return typeof stored === "object" && stored !== null ? identityOf(stored) : null;
}

export const UNKNOWN_FOREIGN =
  "foreign A2A peer: it is not known to deduplicate a messageId, so a SendMessage of unknown outcome is never sent again";
export const UNKNOWN_REPLY =
  "foreign A2A peer: the task's history does not show the reply, and whether it is on its way cannot be told — it is never sent again";
export const UNKNOWN_PEER =
  "the agent changed since the call was recorded (its url, skill or card's trust), or how this application signs its calls (its name, propagateTenant): what was trusted then is not now, so nothing is sent again";

/** What a caller does to have such a message sent again: the framework's own words, none of the agent's. */
export const HOW_TO_TRUST =
  "; its card says that it deduplicates, and the card alone is not trusted: if it is an AGBoss application, name it in target.application (contract.application of a client built by hand) and sign the calls (@Mesh({ signingKey }), a key the agent lists). Both are needed, an unsigned call is never sent again; they help new calls only: this one stays unknown";

/** A message that is not sent again, and how to change that when only the caller's word is missing. */
const notResent = (call: AcceptCall, reason: string): Reconciliation<AcceptResult> =>
  Reconciliation.unknown(call.isUntrusted === true ? reason + HOW_TO_TRUST : reason);

/** What a pending intent was: asked of the agent, or of nobody. */
export async function reconciliationOf(
  call: AcceptCall,
  lookup: Pick<OutboundCallLookup, "storedRequest">,
  messageId: string,
): Promise<Reconciliation<AcceptResult>> {
  const stored = storedIdentityOf(lookup.storedRequest);
  const isSameCall = stableJson(stored) === stableJson(identityOf(acceptRequestOf(call)));
  if (!isSameCall) return Reconciliation.unknown(UNKNOWN_PEER);
  // the agent deduplicates the messageId: sending it again returns the same task
  if (call.peer.kind === A2APeerKind.AGBoss) return Reconciliation.notExecuted();
  if (call.taskId === undefined) {
    return notResent(call, UNKNOWN_FOREIGN);
  }
  const options = call.signal === undefined ? {} : { signal: call.signal };
  // a failed read throws (codes only): Idempotency keeps it as the unreconciled call's cause
  let read: Task;
  try {
    read = await call.client.getTask(
      { tenant: "", id: call.taskId, historyLength: RECONCILE_HISTORY },
      options,
    );
  } catch (error) {
    throw wireErrorOf(error, call.agent, A2AClientOperation.GetTask, call.signal);
  }
  const task = checkedTask({ agent: call.agent, taskId: call.taskId }, read);
  const isArrived = task.history.some((message) => message.messageId === messageId);
  return isArrived
    ? Reconciliation.completed<AcceptResult>({
        kind: "task",
        mesh: false, // a foreign peer: no mesh rode
        taskId: call.taskId,
        contextId: call.contextId ?? safeTaskIdOf(task.contextId) ?? "",
      })
    : notResent(call, UNKNOWN_REPLY);
}
