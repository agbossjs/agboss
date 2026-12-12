import type {
  AwaitReplyOutcome,
  DecidedOutcome,
  RepliedOutcome,
} from "../../channels/channel-outcome.js";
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
  /** Answers the pause as the person the vendor verified (`options.actor`), in its tenant (`options.tenantId`). */
  resume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown>;
  /** Lists pauses: with `pauseId` the one a button or a comment names, and its `tenantId`. */
  listPauses(query?: PausesQuery & ChannelTransportScope): Promise<Page<ListedPause>>;
}

/** What every notice the contract delivers carries: the pause, its question, and the id a redelivery repeats. */
export interface TransportNotice {
  /** The pause the notice is about. */
  readonly pauseId: string;
  /** The same on every redelivery: what a transport deduplicates by. */
  readonly deliveryId: string;
  /** What the pause asks. */
  readonly input: unknown;
}

/** A send as the contract makes it: a first one, or one that replaces an older pause (`replaces`, #946). */
export interface TransportSendAsk {
  /** The pause to send: the id the message carries. */
  readonly pauseId: string;
  /** What it asks. */
  readonly input: unknown;
  /** Its chain of custody so far. */
  readonly trail: readonly PauseTrailEntry[];
  /** When it expires; absent: no deadline. */
  readonly expiresAt?: Date;
  /** Who it is for; absent: nobody in particular. */
  readonly assignees?: readonly string[];
  /** The pause this send replaces: its message's buttons come off. */
  readonly replaces?: { readonly pauseId: string };
}

/**
 * The transport's `@Channel` instance as the contract calls it — the erased form of `ChannelHandler`: a channel typed by
 * its target is one (its methods take the target's `input`, read here as data).
 */
export interface TransportChannel {
  /** Sends the pause to the vendor. */
  send(ask: TransportSendAsk): Promise<unknown>;
  /** The pause closed: its message updated once per delivery. */
  onPauseClosed?(
    event: TransportNotice & {
      readonly reason: PauseClosedReason;
      readonly closedAt: Date;
      readonly actor?: PauseActor;
      readonly answer?: unknown;
    },
  ): Promise<void>;
  /** The pause has another deadline. */
  onPauseTimeoutChanged?(
    event: TransportNotice & { readonly expiresAt?: Date; readonly previousExpiresAt?: Date },
  ): Promise<void>;
  /** The pause's deadline is near. */
  onPauseExpiring?(event: TransportNotice & { readonly expiresAt: Date }): Promise<void>;
  /** The pause was reassigned in place. */
  onPauseReassigned?(
    event: TransportNotice & {
      readonly previousTarget: string;
      readonly previousChannel: string;
      readonly channel: string;
    },
  ): Promise<void>;
}

/** What a channel's `poll` returns, its target erased: the decision (or reply) as data, read by the contract. */
export type TransportPollOutcome = AwaitReplyOutcome | DecidedOutcome<unknown> | RepliedOutcome;

/** Who answers in a case: a person the transport's fake vendor knows as allowed to answer, or one the target refuses. */
export enum TransportUser {
  /** The target's `permitAnswer` lets this person answer. */
  Authorized = "authorized",
  /** The target's `permitAnswer` refuses this person. */
  Unauthorized = "unauthorized",
}

/** One answer a person gives in the vendor's UI: a button click, a slash command, a comment. */
export interface TransportAnswer {
  /** The pause it answers: the id the transport put in its message. */
  readonly pauseId: string;
  /** Approve or refuse: the harness writes it in its vendor's words. */
  readonly approve: boolean;
  /** Who answers. */
  readonly user: TransportUser;
}

/** A signed request as the vendor sends it to the webhook: its headers and its raw body. */
export interface TransportWebhookRequest {
  /** The request's headers, the signature and the timestamp among them. */
  readonly headers: Readonly<Record<string, string>>;
  /** The raw body the signature covers. */
  readonly body: string;
}

/** What a case gives the harness: the application the transport calls, and the clock its replay window is read on. */
export interface ChannelTransportContext {
  /** The fake tenanted application the transport calls. */
  readonly app: ChannelTransportApp;
  /** The application's clock: the replay window is read on it. */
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
  natFree(answer: TransportAnswer): Promise<TransportPollOutcome | undefined>;
  /** How many edits of its message for `pauseId` the transport made at the vendor (button removal, a status line). */
  upstreamEdits(pauseId: string): number;
  /** Whether the transport took the message of `pauseId` down (or its buttons off) as replaced by a later send. */
  isReplaced(pauseId: string): boolean;
  /** After the case: close what the harness opened. */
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
  /** A fresh harness for one case, over the case's application and clock. */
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
