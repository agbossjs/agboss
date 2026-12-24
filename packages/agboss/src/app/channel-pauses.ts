import { invalidDto } from "../dto/errors.js";
import { channelNameOf } from "../channels/channel-name.js";
import { definedFields } from "../core/defined-fields.js";
import { ValidationError } from "../core/error-families/effect-errors.js";
import type { Class } from "../components/injection.js";
import { copyOf } from "../infrastructure/instants.js";
import { PauseStatus, type PauseKind, type PauseRecord } from "../infrastructure/pause-record.js";
import { channelSeamOf, type ChannelSeam } from "./channel-seam.js";
import type { Page, PageQuery } from "./page.js";
import { pausePageIn } from "./pause-page.js";

/**
 * The lookup a channel transport matches its own message with. `app.listPauses` shows a pause's `externalRef` through
 * the PII masks of its workflow, and a chat or message id reads like a phone number to one: a reference compared there
 * may never be equal. This is the one read that gives it as the channel's `send` returned it.
 */

/** Which pauses of its channel a transport looks up: by `pauseId`, by `externalRef`, or the open ones. */
export interface ChannelPauseQuery extends PageQuery {
  /**
   * The `@Channel` the transport listens for (the class or its name): only pauses asked through it are found, so no listener
   * answers another channel's.
   */
  readonly channel: string | Class;
  /** The pause of this id, open or closed: a click on a closed card is told apart from a click on nothing. */
  readonly pauseId?: string;
  /** The open pauses whose message this is, compared exactly. More than one: answer none. */
  readonly externalRef?: string;
  /**
   * With `externalRef`: the closed ones too. For a person who answered the card itself just after it closed, once no open pause was
   * found: tell them so, and never tell it to people who only talk below it.
   */
  readonly anyStatus?: true;
  /**
   * Only this tenant's. An application with a `tenantContext` needs it, or `allTenants`
   * (`ValidationError.TenantRequired`); one without has a single tenant.
   */
  readonly tenantId?: string;
  /** Every tenant's, for a listener that serves several: the pause found says whose it is. Not with `tenantId`. */
  readonly allTenants?: true;
}

/** A pause as its channel transport finds it: what routes an answer, never what was asked or which persons were. */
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
  /** The groups it is for: what the transport verifies the person's membership of (`verifiedActor`); absent: none. */
  readonly assigneeGroups?: readonly string[];
  /** The organisation its assignees are of: the actor must carry it as `orgId`; absent: none was named. */
  readonly assigneeOrgId?: string;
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
  ...definedFields({
    assigneeGroups: pause.assigneeGroups,
    assigneeOrgId: pause.assigneeOrgId,
  }),
  askedAt: copyOf(pause.askedAt),
  ...(pause.expiresAt === undefined ? {} : { expiresAt: copyOf(pause.expiresAt) }),
});

const refused = (path: string, reason: string) =>
  invalidDto({ dto: "ChannelPauseQuery", issues: [{ path, reason }] });

/** The query's tenant as the page read takes it, checked: named, or every tenant's where that was asked for or is the one. */
function tenantOf(
  { channel, tenantId, allTenants }: ChannelPauseQuery,
  isTenanted: boolean,
): { readonly tenantId: string } | { readonly allTenants: true } {
  // a JavaScript caller may leave it out: without it the lookup would find other channels' pauses
  if ((channel as unknown) === undefined || channel === "")
    throw refused("channel", "name the channel the transport listens for");
  if (tenantId !== undefined && allTenants !== undefined)
    throw refused("allTenants", "give a tenantId or allTenants, not both");
  if (tenantId !== undefined) return { tenantId };
  if (allTenants !== true && isTenanted)
    throw new ValidationError.TenantRequired({
      operation: "findChannelPauses",
      help: "pass { tenantId }, or { allTenants: true } for a listener that serves every tenant: the application declares a tenantContext",
    });
  return { allTenants: true };
}

type Tenant = ReturnType<typeof tenantOf>;

/** The statuses a query selects: any for a named pause, or for a card when it asks for that; else the open ones. */
function statusOf({ pauseId, externalRef, anyStatus }: ChannelPauseQuery): {
  readonly status?: readonly PauseStatus[];
} {
  if (anyStatus !== undefined && externalRef === undefined)
    throw refused("anyStatus", "name the message (externalRef) whose closed pauses are looked for");
  return pauseId === undefined && anyStatus !== true ? {} : { status: ANY_STATUS };
}

/**
 * An event that finds nothing by the listener's channel may be about a pause of a channel that was renamed: throws for an open one
 * whose channel this build has not, so the answer is not dropped in silence. Another channel's of this build stays unfound.
 */
async function assertNotGone(
  { pauses, goneChannelOf }: ChannelSeam,
  { channel, externalRef, pauseId }: ChannelPauseQuery,
  tenant: Tenant,
): Promise<void> {
  if (externalRef === undefined && pauseId === undefined) return;
  const page = await pausePageIn(pauses, { ...definedFields({ externalRef, pauseId }), ...tenant });
  const asked = typeof channel === "string" ? channel : (channelNameOf(channel) ?? channel.name);
  for (const pause of page.pauses) {
    const gone = goneChannelOf(pause, asked);
    if (gone !== undefined) throw gone;
  }
}

/**
 * The pauses a channel transport's inbound event may be about, with their `externalRef` as `send` returned it.
 *
 * **For channel transport packages only** (`@agboss/slack`, `@agboss/telegram`, `@agboss/github` and packages like
 * them), to match an inbound event with the message they sent. An application, an operator's tool or a log reads
 * `app.listPauses`, where the reference is masked by the workflow's PII policies; never pass what this returns to one.
 *
 * Rejects with `PauseError.PermissionDenied` when the `pauseId` or the `externalRef` is an open pause's whose own channel is not in this
 * build (renamed or removed): give it to `channelRefusalOf` like a failure of `app.enqueueResume`, so that the person is told.
 */
export async function findChannelPauses(
  app: object,
  query: ChannelPauseQuery,
): Promise<Page<ChannelPause>> {
  const seam = channelSeamOf(app);
  const { pauses } = seam;
  const tenant = tenantOf(query, seam.hasTenantContext);
  const { cursor, limit, channel, externalRef, pauseId } = query;
  const page = await pausePageIn(pauses, {
    ...definedFields({ cursor, limit, channel, externalRef, pauseId }),
    ...tenant,
    ...statusOf(query),
  });
  if (page.pauses.length === 0) await assertNotGone(seam, query, tenant);
  const items = page.pauses.map(foundOf);
  return page.nextCursor === undefined ? { items } : { items, nextCursor: page.nextCursor };
}
