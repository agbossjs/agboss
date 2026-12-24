import { assignmentOf } from "../../channels/pause-assignment.js";
import type { ChannelSenderSend } from "../../channels/channel-sender.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import { AGBossError, type MessageErrorOptions } from "../../core/errors.js";
import type { PauseToolCallSummary, PauseTrailEntry } from "../../channels/pause-contexts.js";
import {
  pauseKeyOf,
  PauseStatus,
  type PauseKind,
  type PauseRecord,
} from "../../infrastructure/pause-record.js";
import { copyOf } from "../../infrastructure/instants.js";
import { copiedTrail } from "../../infrastructure/pause-copies.js";
import { livePauseOf } from "../../run/waiting-pauses.js";
import { PauseRespondent } from "../../pause/respondent.js";

/** A reassigned pause's chain (#946): what its channel is sent, and the pause a step goes on with. */

/** A pause's chain of custody as a channel and a hook read it. */
export const trailOf = (pause: Pick<PauseRecord, "trail">): readonly PauseTrailEntry[] =>
  copiedTrail(pause.trail);

/**
 * What a channel is sent for `pause`: its id, what it asks (`input`, with the tool call an approval
 * waits on), its deadline, who it is for and its chain of custody — and, for a replacement a
 * reassignment made (#946), the pause it replaces (`replaces`); a first send has none. The one
 * place the ask is built, for the step's own send and the re-send of a reassigned pause.
 */
export const askOfPause = (pause: PauseRecord): ChannelSenderSend => ({
  pauseId: pause.pauseId,
  input: pause.input,
  ...(pause.toolCall === undefined ? {} : { toolCall: pause.toolCall }),
  ...(pause.expiresAt === undefined ? {} : { expiresAt: copyOf(pause.expiresAt) }),
  ...assignmentOf(pause),
  trail: trailOf(pause),
  ...(pause.reassignedFrom === undefined ? {} : { replaces: { pauseId: pause.reassignedFrom } }),
});

/**
 * The pause live for the step's pause (#946): a reassigned approval's step finds its first pause by
 * the step key — `Cancelled / Reassigned` — and goes on with the replacement, which is `Pending`
 * (it interrupts again at it) or answered (it takes the answer). The record itself otherwise.
 */
export async function livePauseAfter(
  pauses: PausedExecutionRepository,
  pause: PauseRecord,
): Promise<PauseRecord> {
  if (pause.reassignedTo === undefined) return pause;
  const records = await pauses.findAllByTenantIdAndRootExecutionId(
    pause.tenantId,
    pause.rootExecutionId,
  );
  return (
    livePauseOf(new Map(records.map((record) => [record.pauseId, record])), pause.pauseId) ?? pause
  );
}

/**
 * Whether two ids name one pause (#946): the same, or two of one chain of reassignments — an interrupt keeps the id its pause
 * had when the step stopped, an answer may name the pause by a later one. A pause that ended before it is another chain's.
 */
export async function isSamePause(
  pauses: PausedExecutionRepository,
  tenantId: string,
  ids: readonly [string, string],
): Promise<boolean> {
  const [one, other] = await Promise.all(
    ids.map(async (id) => {
      const found = await pauses.findByTenantIdAndPauseId(tenantId, id);
      return found === undefined ? undefined : (await livePauseAfter(pauses, found)).pauseId;
    }),
  );
  return one !== undefined && one === other;
}

/**
 * The step key found a pause whose question is not the step's (#946): a step key names no question
 * by itself — a tool call id a model chose may look like a replacement's `~r<n>` — so a record found
 * by it is reused only for the question it was made for. Refused, never answered: its answer would
 * be another question's. The message names the pause by its key, never its id.
 */
export class PauseStepKeyMismatchError extends AGBossError {
  static override readonly code = "pause.step-key-mismatch" as const;
  declare readonly code: typeof PauseStepKeyMismatchError.code;
  override name = "PauseStepKeyMismatchError";

  constructor(options: MessageErrorOptions) {
    super(options.message, options);
  }
}

/** A value as text with its object keys in order: two asks are the same when this text is. */
function canonicalText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalText(item)}`).join(",")}}`;
}

/** The part of an ask a re-entry compares: the keys of its identity, or all of it. */
const comparedOf = (
  input: Readonly<Record<string, unknown>>,
  identity: readonly string[] | undefined,
): unknown =>
  identity === undefined ? input : Object.fromEntries(identity.map((key) => [key, input[key]]));

/** Throws unless the pause found by the step's key asks the question the step asks (its kind and its ask). */
export function assertSameQuestion(
  found: PauseRecord,
  question: {
    readonly kind: PauseKind;
    readonly input: Readonly<Record<string, unknown>>;
    readonly identity?: readonly string[] | undefined;
    readonly toolCall?: PauseToolCallSummary | undefined;
  },
): void {
  const { identity } = question;
  if (
    found.kind === question.kind &&
    canonicalText(comparedOf(found.input, identity)) ===
      canonicalText(comparedOf(question.input, identity)) &&
    canonicalText(found.toolCall) === canonicalText(question.toolCall)
  )
    return;
  throw new PauseStepKeyMismatchError({
    message: `pause ${pauseKeyOf(found.tenantId, found.pauseId)} was found by a step key but asks another question: it is not reused`,
  });
}

/** What a delegate pause's decision names as its decider: never the actor's id (#1471, #1453 decision 118). */
export const DELEGATED_APPROVER = "an approver";

/**
 * Who decided, as a label that names no person: `owner` (the thread's owner) for an owner's pause or an answer with
 * no actor, else the fixed label of a delegate's. The actor's id stays in the pause's own records.
 */
export const deciderOf = (
  pause: Pick<PauseRecord, "respondent">,
  actor: unknown,
  owner: string,
): string =>
  actor === undefined || pause.respondent === PauseRespondent.Owner ? owner : DELEGATED_APPROVER;

/**
 * Whether a resume's value names an earlier pause of `pause`'s step (its execution, node, visit and item) that is spent:
 * closed (`Cancelled`: expired, withdrawn) or its answer taken (`Taken`). Such a value was that pause's — the step's
 * later pause waits at its next interrupt (#1571). Anything else — this very pause, an unknown id, another step's
 * pause, one still waiting or answered and untaken — is `false`: the step throws loudly, never waits on silently.
 */
export async function isSpentPauseOfStep(
  pauses: Pick<PausedExecutionRepository, "findByTenantIdAndPauseId">,
  pause: PauseRecord,
  resumed: unknown,
): Promise<boolean> {
  if (typeof resumed !== "string" || resumed === pause.pauseId) return false;
  const earlier = await pauses.findByTenantIdAndPauseId(pause.tenantId, resumed);
  return (
    earlier?.executionId === pause.executionId &&
    earlier.nodeId === pause.nodeId &&
    earlier.visitNumber === pause.visitNumber &&
    earlier.itemIndex === pause.itemIndex &&
    (earlier.status === PauseStatus.Cancelled || earlier.status === PauseStatus.Taken)
  );
}
