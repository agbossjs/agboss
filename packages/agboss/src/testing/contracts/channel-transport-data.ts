import type {
  AwaitReplyOutcome,
  DecidedOutcome,
  RepliedOutcome,
} from "../../channels/channel-outcome.js";
import type { PauseActor, PauseTrailEntry } from "../../channels/pause-contexts.js";
import type { PauseFilter } from "../../infrastructure/pause-notices.js";
import type { PauseClosedReason } from "../../infrastructure/pause-record.js";
import type { Class } from "../../components/injection.js";
import type { ResumeOptions, ResumeRequest } from "../../app/types.js";
import type { Milliseconds } from "../../units/index.js";
import type { VirtualClock } from "../clock.js";

/**
 * What `channelTransportContract` (#1520) asks of a channel transport package (`@agboss/github`, `@agboss/telegram`,
 * `@agboss/slack`, yours): its channel, its webhook listener and its NAT-free mode, each over a fake of its vendor's API it
 * controls, and the application the contract gives it. Nothing here names a vendor: a click, a slash command and a comment are
 * all an `TransportAnswer` the harness turns into its own request or update.
 */

/**
 * What a transport's listener and poller call on the application — an application of `createApp` is one, tenanted or
 * not (`AnyTenantApp` too): a transport takes this type, so the contract's fake application fits it as well. The pause a button
 * or a comment names, its tenant and its message are looked up with `findChannelPauses(app, …)`, and the start of a listener is
 * checked with `assertTakesChannelAnswers(app, { isTenantNamed })`, both of `@agboss/core/channel-transport` (#1520).
 */
export interface ChannelTransportApp {
  /**
   * Records the answer as the person the vendor verified (`options.actor`), in the pause's tenant (`options.tenantId`), and
   * runs nothing: the transport acknowledges at once. There is no `resume` here: it would hold the vendor's request for as
   * long as the execution runs.
   */
  enqueueResume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown>;
  /**
   * The application's runtime services a listener or a poller needs: its `Clock` (the replay window and the delivery
   * ledger are read on it — the business clock, `RUNTIME_CLOCK` is the stores'), its `Logger`, its `RateLimitRepository`.
   */
  resolve<T>(token: Class<T>): T;
}

/** What every notice the contract delivers carries: the pause, its question, and the id a redelivery repeats. */
export interface TransportNotice {
  /** The pause the notice is about. */
  readonly pauseId: string;
  /**
   * The delivery ref the channel's `send` returned for the pause (#1565): the one thing a pod that did not send the card
   * has to find it by. Absent when `send` returned none: the notice then edits nothing.
   */
  readonly externalRef?: string;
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

/** Where an answer arrives, against the message the pause's channel sent (the pause's `externalRef`). */
export enum TransportDelivery {
  /** On the pause's own message: the card `send` returned the ref of. */
  OnCard = "on-card",
  /**
   * On another message — another thread, chat or channel than the pause's card — that names the same pause: a forged or
   * misdirected answer. The transport must not resume the pause from it (the binding check).
   */
  OffCard = "off-card",
}

/** One answer a person gives in the vendor's UI: a button click, a slash command, a comment. */
export interface TransportAnswer {
  /** The pause it answers: the id the transport put in its message. */
  readonly pauseId: string;
  /** Approve or refuse: the harness writes it in its vendor's words. */
  readonly approve: boolean;
  /** Who answers. */
  readonly user: TransportUser;
  /** Where it arrives; absent: on the pause's card. */
  readonly delivery?: TransportDelivery;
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
  /**
   * The name of the `@Channel` the pause is asked through: what the listener is told it listens for, and names in every
   * `findChannelPauses(app, { channel, … })`.
   */
  readonly channel: string;
  /**
   * Whether the harness gives its listener and its NAT-free mode a tenant to look in, or `allTenants: true`. `false` in one case:
   * give neither, and the transport must not start (`assertTakesChannelAnswers`), for the application has many.
   */
  readonly isTenantNamed: boolean;
}

/** One case's transport over its fake vendor. */
export interface ChannelTransportHarness {
  /** The transport's `@Channel` instance, its fake vendor behind it. */
  readonly channel: TransportChannel;
  /**
   * The `externalRef` the channel's `send` returned for `TRANSPORT_PAUSE` (the harness sends it before it returns): the
   * contract records it on the fake application's pause, as the core does, and tells it in every notice. A transport that
   * records no ref has nothing to bind an answer to and cannot pass the contract.
   */
  readonly externalRef: string;
  /**
   * A second instance of the channel over the same vendor with none of the first's in-memory state — the pod the notice
   * was not sent from. A notice delivered to it must find the card by `event.externalRef` alone.
   */
  anotherPod(): TransportChannel | Promise<TransportChannel>;
  /** The actor the transport resolves `user` to: what reaches `app.enqueueResume` and `ChannelOutcome.decided(…, { actor })`. */
  actorOf(user: TransportUser): PauseActor;
  /** The webhook request the vendor sends for `answer`, signed and stamped at the clock's now. */
  webhookRequest(
    answer: TransportAnswer,
  ): TransportWebhookRequest | Promise<TransportWebhookRequest>;
  /**
   * The vendor's next delivery of `request`: the same answer and delivery id, given by the person when `request` was, stamped (and
   * signed) at the clock's now where the vendor stamps its deliveries. The same request for one that stamps none.
   */
  redelivery(
    request: TransportWebhookRequest,
  ): TransportWebhookRequest | Promise<TransportWebhookRequest>;
  /**
   * The webhook listener's handling of one request: the HTTP status it answers with, once the answer is recorded or refused and
   * never after the execution it continues. A 5xx asks the vendor for a redelivery: only what may succeed later is one.
   */
  handle(request: TransportWebhookRequest): Promise<number>;
  /**
   * NAT-free mode, one round: `answer` is put at the vendor and the transport reads it the way it does with no inbound port
   * (`start*Polling`, `start*SocketMode`, or its channel's `poll`). A transport that polls through `poll()` returns its
   * outcome for `ask`; one that calls `app.enqueueResume` itself returns `undefined`.
   */
  natFree(answer: TransportAnswer): Promise<TransportPollOutcome | undefined>;
  /**
   * The next round of the NAT-free mode with nothing new at the vendor: what it still holds, or the transport kept, is read
   * again. An answer whose recording failed in the round before must be in it.
   */
  natFreeAgain(): Promise<TransportPollOutcome | undefined>;
  /**
   * What the transport told the person of answers it could not say were taken, in order, as they read it at the vendor (an ephemeral
   * message, a callback's text, a comment): one text for one answer and one refusal however often it is delivered. `not-possible-now` is two:
   * with `mayPass` the answer may still count, without it nobody could confirm it. Neither says that it was not taken: it may be recorded.
   */
  told(): readonly string[];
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
  /**
   * The vendor delivers a failed webhook again only when somebody asks it to (GitHub), or never (a Slack click). The webhook still
   * answers a 5xx, which the vendor lists as failed, and the person is told at once, in one text, that nobody knows whether the
   * answer was saved: nobody tries again for them. Absent: the vendor repeats it, and a failure that may pass is told to nobody.
   * A transport with both kinds (Slack's events and clicks) runs the contract once for each, and chooses its text by the kind of
   * the delivery, not by the vendor.
   */
  readonly neverRedelivers?: true;
  /**
   * The header that carries the webhook's shared secret (Telegram's `X-Telegram-Bot-Api-Secret-Token`) for a vendor that
   * signs nothing: its `webhookRequest` carries it, a request missing it or with another value is refused with 401 before
   * the body is read. Absent: the request is authenticated by a signature over its body, and a tampered body is refused.
   */
  readonly secretHeader?: string;
  /** A fresh harness for one case, over the case's application and clock. */
  harness(
    context: ChannelTransportContext,
  ): ChannelTransportHarness | Promise<ChannelTransportHarness>;
}

/** The tenant of the contract's pause: a tenanted application, so a transport must look it up (`findChannelPauses`). */
export const TRANSPORT_TENANT = "tenant-7";

/** The contract's pause id: 32 hex characters, as the core makes them. */
export const TRANSPORT_PAUSE = "0123456789abcdef0123456789abcdef";

/** The `@Channel` the contract's pause is asked through. */
export const TRANSPORT_CHANNEL = "transport-contract-channel";

/** One call of `app.enqueueResume` the fake application saw. */
export interface SeenResume {
  /** The pause and the answer the transport gave. */
  readonly request: ResumeRequest;
  /** The tenant and the verified actor it resumed as. */
  readonly options: ResumeOptions | undefined;
  /** Whether the fake application recorded it (a refused one is seen, not recorded). */
  readonly isRecorded: boolean;
}

/** One lookup of the pause the fake application saw (`findChannelPauses`): the tenant, when it named one, and its filter. */
export interface SeenLookup {
  readonly tenantId?: string;
  readonly filter: PauseFilter;
}
