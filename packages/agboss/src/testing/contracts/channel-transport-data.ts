import type { ChannelPollOutcome } from "../../channels/channel-outcome.js";
import type { PauseActor, PauseTrailEntry } from "../../channels/pause-contexts.js";
import type { PauseClosedReason } from "../../infrastructure/pause-record.js";
import type { Page } from "../../app/page.js";
import type { ListedPause, PausesQuery, ResumeOptions, ResumeRequest } from "../../app/types.js";
import type { Milliseconds } from "../../units/index.js";
import type { VirtualClock } from "../clock.js";

/**
 * What `channelTransportContract` (#1520) asks of a channel transport package (`@agboss/github`, `@agboss/telegram`,
 * `@agboss/slack`, yours): its channel, its webhook listener and its NAT-free mode, each over a fake of its vendor's API it
 * controls, and the application the contract gives it. Nothing here names a vendor: a click, a slash command and a comment are
 * all an `TransportAnswer` the harness turns into its own request or update.
 */

/** A listing's scope as a transport names it: one tenant (or the default one), or every tenant (`allTenants: true`). */
export type ChannelTransportScope =
  | { readonly tenantId?: string; readonly allTenants?: never }
  | { readonly allTenants: true; readonly tenantId?: never };

/**
 * What a transport's listener and poller call on the application — an application of `createApp` is one, tenanted or
 * not (`AnyTenantApp` too): a transport takes this type, so the contract's fake application fits it as well. On a tenanted
 * application it learns a pause's tenant with `listPauses({ allTenants: true, pauseId, includePauseIds: true })` (#1520).
 */
export interface ChannelTransportApp {
  resume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown>;
  listPauses(query?: PausesQuery & ChannelTransportScope): Promise<Page<ListedPause>>;
}

/** What every notice the contract delivers carries: the pause, its question, and the id a redelivery repeats. */
export interface TransportNotice {
  readonly pauseId: string;
  readonly deliveryId: string;
  readonly input: unknown;
}

/** A send as the contract makes it: a first one, or one that replaces an older pause (`replaces`, #946). */
export interface TransportSendAsk {
  readonly pauseId: string;
  readonly input: unknown;
  readonly trail: readonly PauseTrailEntry[];
  readonly expiresAt?: Date;
  readonly assignees?: readonly string[];
  readonly replaces?: { readonly pauseId: string };
}

/**
 * The transport's `@Channel` instance as the contract calls it — the erased form of `ChannelHandler`: a channel typed by
 * its target is one (its methods take the target's `input`, read here as data).
 */
export interface TransportChannel {
  send(ask: TransportSendAsk): Promise<unknown>;
  onPauseClosed?(
    event: TransportNotice & {
      readonly reason: PauseClosedReason;
      readonly closedAt: Date;
      readonly actor?: PauseActor;
      readonly answer?: unknown;
    },
  ): Promise<void>;
  onPauseTimeoutChanged?(
    event: TransportNotice & { readonly expiresAt?: Date; readonly previousExpiresAt?: Date },
  ): Promise<void>;
  onPauseExpiring?(event: TransportNotice & { readonly expiresAt: Date }): Promise<void>;
  onPauseReassigned?(
    event: TransportNotice & {
      readonly previousTarget: string;
      readonly previousChannel: string;
      readonly channel: string;
    },
  ): Promise<void>;
}

/** Who answers in a case: a person the transport's fake vendor knows as allowed to answer, or one the target refuses. */
export enum TransportUser {
  Authorized = "authorized",
  Unauthorized = "unauthorized",
}

/** One answer a person gives in the vendor's UI: a button click, a slash command, a comment. */
export interface TransportAnswer {
  /** The pause it answers: the id the transport put in its message. */
  readonly pauseId: string;
  /** Approve or refuse: the harness writes it in its vendor's words. */
  readonly approve: boolean;
  readonly user: TransportUser;
}

/** A signed request as the vendor sends it to the webhook: its headers and its raw body. */
export interface TransportWebhookRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What a case gives the harness: the application the transport calls, and the clock its replay window is read on. */
export interface ChannelTransportContext {
  readonly app: ChannelTransportApp;
  readonly clock: VirtualClock;
}

/** One case's transport over its fake vendor. */
export interface ChannelTransportHarness {
  /** The transport's `@Channel` instance, its fake vendor behind it. */
  readonly channel: TransportChannel;
  /** The actor the transport resolves `user` to: what reaches `app.resume` and `ChannelOutcome.decided(…, { actor })`. */
  actorOf(user: TransportUser): PauseActor;
  /** The webhook request the vendor sends for `answer`, signed and stamped at the clock's now. */
  webhookRequest(
    answer: TransportAnswer,
  ): TransportWebhookRequest | Promise<TransportWebhookRequest>;
  /** The webhook listener's handling of one request: the HTTP status it answers with. */
  handle(request: TransportWebhookRequest): Promise<number>;
  /**
   * NAT-free mode, one round: `answer` is put at the vendor and the transport reads it the way it does with no inbound port
   * (`start*Polling`, `start*SocketMode`, or its channel's `poll`). A transport that polls through `poll()` returns its
   * outcome for `ask`; one that calls `app.resume` itself returns `undefined`.
   */
  natFree(answer: TransportAnswer): Promise<ChannelPollOutcome<unknown> | undefined>;
  /** How many edits of its message for `pauseId` the transport made at the vendor (button removal, a status line). */
  upstreamEdits(pauseId: string): number;
  /** Whether the transport took the message of `pauseId` down (or its buttons off) as replaced by a later send. */
  isReplaced(pauseId: string): boolean;
  close?(): void | Promise<void>;
}

/** The target of the contract: its name, how a harness is made, and its vendor's replay window. */
export interface ChannelTransportTarget {
  /** Shown in the suite title: "Telegram". */
  readonly name: string;
  /**
   * How old a signed request may be before the webhook refuses it as a replay; absent for a vendor that stamps no time
   * (GitHub): its replays are refused by their delivery id instead.
   */
  readonly replayWindow?: Milliseconds;
  harness(
    context: ChannelTransportContext,
  ): ChannelTransportHarness | Promise<ChannelTransportHarness>;
}

/** The tenant of the contract's pause: a tenanted application, so a transport must look it up (`listPauses({ pauseId })`). */
export const TRANSPORT_TENANT = "tenant-7";

/** The contract's pause id: 32 hex characters, as the core makes them. */
export const TRANSPORT_PAUSE = "0123456789abcdef0123456789abcdef";

/** One call of `app.resume` the fake application saw. */
export interface SeenResume {
  readonly request: ResumeRequest;
  readonly options: ResumeOptions | undefined;
  /** Whether the fake application recorded it (a refused one is seen, not recorded). */
  readonly isRecorded: boolean;
}
