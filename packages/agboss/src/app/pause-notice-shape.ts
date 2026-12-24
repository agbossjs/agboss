import { assignmentOf } from "../channels/pause-assignment.js";
import type {
  PauseActor,
  PauseToolCallSummary,
  PauseTrailEntry,
  PauseAssignment,
} from "../channels/pause-contexts.js";
import type { PauseNotice } from "../infrastructure/pause-notices.js";
import { copyOf } from "../infrastructure/instants.js";
import { copiedTrail } from "../infrastructure/pause-copies.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { ChannelListenerEventBase } from "../pause/notice-events.js";

/** What an event says of a pause's question and custody: split from `pause-notices.ts`. */

/** What a pause asks as its channel is told: the input and, for an approval, the tool call. */
export const askedOf = (
  pause: PauseRecord,
): {
  readonly input: Readonly<Record<string, unknown>>;
  readonly toolCall?: PauseToolCallSummary;
} => ({
  input: pause.input,
  ...(pause.toolCall === undefined ? {} : { toolCall: pause.toolCall }),
});

/**
 * The pause's `externalRef` as its channel is told it (#1565): the delivery ref its `send` returned, so a pod that did
 * not send the card finds it from the event alone. Only a ref there is — a pause with none, or an empty one, has
 * nothing to find, and the event says so by carrying no `externalRef`: the channel never guesses a card.
 */
export const referencedOf = (pause: PauseRecord): { readonly externalRef?: string } =>
  pause.externalRef === undefined || pause.externalRef === ""
    ? {}
    : { externalRef: pause.externalRef };

/**
 * What a pause asks and who has it, as a listener is told: every text through the mask of the
 * pause's own workflow (its PII policy) — the input, the tool call, the assignees, the external
 * reference and the whole chain of custody, a reassignment's reason included.
 */
export async function listenedOf(
  pause: PauseRecord,
  masked: (value: unknown) => Promise<unknown>,
): Promise<
  Pick<
    ChannelListenerEventBase,
    "input" | "toolCall" | keyof PauseAssignment | "externalRef" | "trail"
  >
> {
  const shown = (await masked({
    input: pause.input,
    toolCall: pause.toolCall,
    ...assignmentOf(pause),
    externalRef: pause.externalRef,
    trail: pause.trail,
  })) as Pick<
    ChannelListenerEventBase,
    "input" | "toolCall" | keyof PauseAssignment | "externalRef"
  > & {
    readonly trail: readonly PauseTrailEntry[];
  };
  return {
    input: shown.input,
    ...(shown.toolCall === undefined ? {} : { toolCall: shown.toolCall }),
    ...assignmentOf(shown),
    ...(shown.externalRef === undefined ? {} : { externalRef: shown.externalRef }),
    trail: copiedTrail(shown.trail),
  };
}

/** The actor as a listener is told: its texts through the pause's own workflow's mask. */
export const maskedActor = async (
  sources: { readonly masked: (value: unknown) => Promise<unknown> },
  actor: PauseActor,
): Promise<PauseActor> => (await sources.masked(actor)) as PauseActor;

/** The deadline a notice names; a notice of a deadline always carries it (the store writes it). */
export function deadlineOf(notice: PauseNotice): Date {
  if (notice.expiresAt === undefined)
    throw new TypeError(`a ${notice.kind} notice names its deadline`);
  return copyOf(notice.expiresAt);
}

/** The deadlines a timeout change moved between; each is absent when the pause had, or has, none. */
export function changedDeadlinesOf(notice: PauseNotice): {
  readonly expiresAt?: Date;
  readonly previousExpiresAt?: Date;
} {
  return {
    ...(notice.expiresAt === undefined ? {} : { expiresAt: copyOf(notice.expiresAt) }),
    ...(notice.previousExpiresAt === undefined
      ? {}
      : { previousExpiresAt: copyOf(notice.previousExpiresAt) }),
  };
}
