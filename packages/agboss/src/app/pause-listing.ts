import { assignmentOf } from "../channels/pause-assignment.js";
import type { PauseAssignment } from "../channels/pause-contexts.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { closedAtOf, closedReasonOf } from "../infrastructure/pause-closing.js";
import {
  pauseRespondentOf,
  pauseKeyOf,
  PauseStatus,
  type PauseRecord,
} from "../infrastructure/pause-record.js";
import { copyOf } from "../infrastructure/instants.js";
import { copiedTrail } from "../infrastructure/pause-copies.js";
import type { Page } from "./page.js";
import type { ListedPause } from "./types.js";
import { pausePageIn } from "./pause-page.js";

/**
 * `app.listPauses` (#943): a tenant's pauses a page at a time, through the store's keyset
 * (`findPageByTenantId`, #935 — a position in the store's insertion order, so inserts and closes
 * between pages skip and repeat nothing). A pause is shown as `result.pending` shows it (a
 * `Channel` pause's id stays with its channel, its `pauseKey` stands for it) with its `ask` masked
 * by its workflow's observability policies on top of the display mask it was stored with.
 */

/** What the listing is made of: the pause store, and the mask of the workflow a pause waits in. */
export interface PauseListing {
  readonly pauses: PausedExecutionRepository;
  /** The observability mask of the pause's workflow; `undefined`: nothing to mask with. */
  readonly maskOf: (pause: PauseRecord) => Promise<ObservabilityMask | undefined>;
}

/** One pause as the listing shows it, what it asks and who has it through `mask`. */
async function listedOf(
  pause: PauseRecord,
  mask: ObservabilityMask | undefined,
  includePauseIds: boolean,
): Promise<ListedPause> {
  const respondent = pauseRespondentOf(pause);
  return {
    // a pause's id is its answer credential (AC3): shown only to a caller who asked for ids; a
    // thread owner reads his own from `result.pending`, which is unchanged
    ...(includePauseIds ? { pauseId: pause.pauseId } : {}),
    tenantId: pause.tenantId,
    respondent,
    step: pause.step,
    target: pause.target,
    ...(pause.channel === undefined ? {} : { channel: pause.channel }),
    childExecutionId: pause.executionId === pause.rootExecutionId ? undefined : pause.executionId,
    itemIndex: pause.itemIndex,
    kind: pause.kind,
    ...(await shownOf(pause, mask)),
    pauseKey: pauseKeyOf(pause.tenantId, pause.pauseId),
    status: pause.status,
    rootExecutionId: pause.rootExecutionId,
    threadId: pause.threadId,
    askedAt: copyOf(pause.askedAt),
    ...(pause.expiresAt === undefined ? {} : { expiresAt: copyOf(pause.expiresAt) }),
    ...closedPartOf(pause),
  };
}

/**
 * What a pause asks and who has it, as the listing shows it: the input, the tool call, the
 * assignees, the external reference and the chain of custody (a reassignment's reason included)
 * through the mask of the pause's own workflow.
 */
async function shownOf(
  pause: PauseRecord,
  mask: ObservabilityMask | undefined,
): Promise<
  Pick<ListedPause, "input" | "toolCall" | keyof PauseAssignment | "externalRef" | "trail">
> {
  const whole = {
    input: pause.input,
    toolCall: pause.toolCall,
    ...assignmentOf(pause),
    externalRef: pause.externalRef,
    trail: pause.trail,
  };
  const shown = (mask === undefined ? whole : await mask.value(whole)) as Pick<
    PauseRecord,
    keyof typeof whole | keyof PauseAssignment
  >;
  return {
    input: shown.input,
    ...(shown.toolCall === undefined ? {} : { toolCall: shown.toolCall }),
    ...assignmentOf(shown),
    ...(shown.externalRef === undefined ? {} : { externalRef: shown.externalRef }),
    trail: copiedTrail(shown.trail),
  };
}

/** What only a closed pause has: why and when it closed, and who answered it. */
function closedPartOf(pause: PauseRecord): Pick<ListedPause, "reason" | "closedAt" | "actor"> {
  if (pause.status === PauseStatus.Pending) return {};
  const closedAt = closedAtOf(pause);
  const actor = pause.answer?.actor;
  return {
    reason: closedReasonOf(pause),
    ...(closedAt === undefined ? {} : { closedAt: copyOf(closedAt) }),
    ...(actor === undefined ? {} : { actor }),
  };
}

/** `app.listPauses` over `listing`. */
export async function listPausesIn(
  listing: PauseListing,
  query: unknown,
): Promise<Page<ListedPause>> {
  const page = await pausePageIn(listing.pauses, query);
  const items: ListedPause[] = [];
  for (const pause of page.pauses)
    items.push(await listedOf(pause, await listing.maskOf(pause), page.includePauseIds));
  return page.nextCursor === undefined ? { items } : { items, nextCursor: page.nextCursor };
}
