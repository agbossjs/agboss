import { invalidDto } from "../dto/errors.js";
import type { Class } from "../components/injection.js";
import { copyOf } from "../infrastructure/instants.js";
import { PauseStatus, type PauseKind, type PauseRecord } from "../infrastructure/pause-record.js";
import { channelSeamOf } from "./channel-seam.js";
import type { Page, PageQuery } from "./page.js";
import { pausePageIn } from "./pause-page.js";

/**
 * The lookup a channel transport matches its own message with. `app.listPauses` shows a pause's `externalRef` through
 * the PII masks of its workflow, and a chat or message id reads like a phone number to one: a reference compared there
 * may never be equal. This is the one read that gives it as the channel's `send` returned it.
 */

/** Which pauses a channel transport looks up: by `pauseId`, by `externalRef`, or its `channel`'s open ones. */
export interface ChannelPauseQuery extends PageQuery {
  /** The pause of this id, open or closed: a click on a closed card is told apart from a click on nothing. */
  readonly pauseId?: string;
  /** The open pauses whose message this is, compared exactly. More than one: answer none. */
  readonly externalRef?: string;
  /** Only pauses asked through this channel (the class or its name). Required without a `pauseId` or an `externalRef`. */
  readonly channel?: string | Class;
  /** Only this tenant's; left out, every tenant's: the pause found says whose it is. */
  readonly tenantId?: string;
}

/** A pause as its channel transport finds it: what routes an answer, never what was asked or who was. */
export interface ChannelPause {
  /** The right to answer the pause: never log it. */
  readonly pauseId: string;
  /** The tenant to answer in. */
  readonly tenantId: string;
  readonly status: PauseStatus;
  readonly kind: PauseKind;
  /** The pause target's name. */
  readonly target: string;
  /** The channel's name; absent when the pause has none. */
  readonly channel?: string;
  /** What the channel's `send` returned, unmasked: compare it, never log or show it. */
  readonly externalRef?: string;
  readonly askedAt: Date;
  readonly expiresAt?: Date;
}

const ANY_STATUS: readonly PauseStatus[] = Object.values(PauseStatus);

const foundOf = (pause: PauseRecord): ChannelPause => ({
  pauseId: pause.pauseId,
  tenantId: pause.tenantId,
  status: pause.status,
  kind: pause.kind,
  target: pause.target,
  ...(pause.channel === undefined ? {} : { channel: pause.channel }),
  ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
  askedAt: copyOf(pause.askedAt),
  ...(pause.expiresAt === undefined ? {} : { expiresAt: copyOf(pause.expiresAt) }),
});

/** A query that names nothing would read every open pause of the application: refused. */
function assertNarrowed(query: ChannelPauseQuery): void {
  if (query.pauseId !== undefined || query.externalRef !== undefined || query.channel !== undefined)
    return;
  throw invalidDto({
    dto: "ChannelPauseQuery",
    issues: [{ path: "(root)", reason: "name a pauseId, an externalRef or a channel" }],
  });
}

/**
 * The pauses a channel transport's inbound event may be about, with their `externalRef` as `send` returned it.
 *
 * **For channel transport packages only** (`@agboss/slack`, `@agboss/telegram`, `@agboss/github` and packages like
 * them), to match an inbound event with the message they sent. An application, an operator's tool or a log reads
 * `app.listPauses`, where the reference is masked by the workflow's PII policies; never pass what this returns to one.
 */
export async function findChannelPauses(
  app: object,
  query: ChannelPauseQuery,
): Promise<Page<ChannelPause>> {
  assertNarrowed(query);
  const { tenantId, pauseId, ...rest } = query;
  const page = await pausePageIn(channelSeamOf(app).pauses, {
    ...rest,
    ...(tenantId === undefined ? { allTenants: true } : { tenantId }),
    ...(pauseId === undefined ? {} : { pauseId, status: ANY_STATUS }),
  });
  const items = page.pauses.map(foundOf);
  return page.nextCursor === undefined ? { items } : { items, nextCursor: page.nextCursor };
}
