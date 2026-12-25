import type { OnUnknownOutcome } from "../../app/outbound-call-types.js";
import { componentOf } from "../../components/metadata.js";
import type { ServiceEffectClass } from "../../components/service-effect.js";
import type { AgentCard } from "@a2a-js/sdk";
import { millisecondsOf } from "../../mesh/mesh-durations.js";
import { signatureTo, type MeshSignature } from "../../mesh/outbound-http.js";
import { minutes, type Milliseconds } from "../../units/index.js";
import { A2A_MESH_EXTENSION, A2A_SKILLS_EXTENSION } from "../a2a-extension-uris.js";
import { A2APeerKind, cardExtensionsOf, type A2ARemotePeer, type CheckedCard } from "./a2a-card.js";

/**
 * The peer one call relies on (#860, design §4.3.3): an AGBoss agent's skill that answers with a
 * direct message (the card's skills extension says `reply: "message"`) deduplicates a `messageId`
 * only as long as it keeps the reply — its mesh extension's `messageIdempotencyRetention`, else
 * the 15 minutes AGBoss keeps one by default — never the task skills' `idempotencyRetention`. So an
 * ambiguous send to it is resent with the same id within that retention only, and past it fails
 * closed (`OutboundCallError.Unreconciled`). A task skill, a foreign agent: the card's peer as it is.
 *
 * What a card says is the agent's own claim, and a second send may be a second payment (#1619): a message is deduplicated for
 * sure only by an agent the caller itself declares an AGBoss application (`target.application`), as an MCP server is, and only
 * when the request is signed: the agent then keeps it under `mesh:<caller>`, whatever the credential, and gives a caller it knows
 * by none an owner of its own for each message, under which no repeat is found. To any other the call relies on nothing.
 */

/** What AGBoss keeps a direct reply for when its card does not say (`retention.a2aMessages`). */
export const DEFAULT_MESSAGE_RETENTION: Milliseconds = minutes(15);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The params of the card's entry for `uri`; `{}` without them. */
const paramsOf = (card: AgentCard, uri: string): Readonly<Record<string, unknown>> => {
  const params = cardExtensionsOf(card).find((entry) => entry.uri === uri)?.params;
  return isRecord(params) ? params : {};
};

/** Whether the card says that each skill a call may reach answers with a direct message: `skill`, or any of the card's when unnamed (the agent chooses). */
function directRepliesOf(card: AgentCard, skill: string | undefined): readonly boolean[] {
  const declared = paramsOf(card, A2A_SKILLS_EXTENSION).skills;
  const ids = skill === undefined ? card.skills.map((each) => each.id) : [skill];
  return ids.map((id) => {
    const entry = isRecord(declared) ? declared[id] : undefined;
    return isRecord(entry) && entry.reply === "message";
  });
}

/** The message retention an AGBoss card declares; the default when it declares none valid. */
function messageRetentionOf(card: AgentCard): Milliseconds {
  const declared = paramsOf(card, A2A_MESH_EXTENSION).messageIdempotencyRetention;
  const retention = typeof declared === "string" ? millisecondsOf(declared) : undefined;
  return retention === undefined || retention <= 0 ? DEFAULT_MESSAGE_RETENTION : retention;
}

/** Whose word a call's resends rest on. */
export interface CallPeer {
  /** What the call relies on. */
  readonly peer: A2ARemotePeer;
  /** The card says that the agent deduplicates, and only the caller's declaration or signature is missing: the error says how to give them. */
  readonly isUntrusted: boolean;
  /** How the call is signed, when its resends rest on that: the agent finds no repeat signed otherwise. */
  readonly signature?: MeshSignature;
}

/** The peer a call to `skill` relies on; `application` is the one the caller declares the agent to be, `signature` how its requests are signed. */
export function callPeerOf(
  { card, peer }: CheckedCard,
  skill: string | undefined,
  application: string | undefined,
  signature = signatureTo(application),
): CallPeer {
  const isAGBoss = peer.kind === A2APeerKind.AGBoss;
  if (application === undefined || signature === undefined) {
    const foreign = { idempotencyRetention: undefined, mesh: peer.mesh };
    return { peer: { kind: A2APeerKind.Foreign, ...foreign }, isUntrusted: isAGBoss };
  }
  if (!isAGBoss) return { peer, isUntrusted: false };
  const direct = directRepliesOf(card, skill);
  if (!direct.includes(true)) return { peer, isUntrusted: false, signature };
  const kept = messageRetentionOf(card);
  // the agent may choose a skill of either kind: what holds for both
  const least = Math.min(kept, peer.idempotencyRetention) as Milliseconds;
  const idempotencyRetention = direct.includes(false) ? least : kept;
  return { peer: { ...peer, idempotencyRetention }, isUntrusted: false, signature };
}

/** What a repeat of cannot do harm: a call of an agent that declares it is an ordinary failure when its outcome is unknown. */
const HARMLESS: ReadonlySet<ServiceEffectClass | undefined> = new Set<ServiceEffectClass>([
  "pure",
  "reads",
  "writes-idempotent",
]);

/** What a send of unknown outcome to the agent does (#1843): it holds the execution, unless its `@A2AAgent` says it does no harm. */
export function onUnknownOf(client: unknown): OnUnknownOutcome {
  const meta = typeof client === "function" ? componentOf(client) : undefined;
  return meta?.kind === "a2a-agent" && HARMLESS.has(meta.meta.effect) ? "fail" : "hold";
}
