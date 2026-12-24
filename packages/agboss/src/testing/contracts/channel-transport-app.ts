import { goneChannel } from "../../app/answer-target.js";
import { attachChannelSeam } from "../../app/channel-seam.js";
import type { ResumeOptions, ResumeRequest } from "../../app/types.js";
import { PauseError } from "../../core/error-families/pause-errors.js";
import type { PauseFilter, PausePage } from "../../infrastructure/pause-notices.js";
import {
  PauseClosedReason,
  PauseStatus,
  type PauseRecord,
} from "../../infrastructure/pause-record.js";
import { pauseKeyOf } from "../../infrastructure/pause-key.js";
import { Clock } from "../../infrastructure/clock.js";
import { InMemoryDatabase } from "../../infrastructure/in-memory-database.js";
import { Logger, type LogEntry } from "../../infrastructure/logger.js";
import {
  InMemoryRateLimitRepository,
  RateLimitRepository,
} from "../../infrastructure/rate-limit.repository.js";
import { applicationContextOf } from "../../flow/context/application-context.js";
import type { Class } from "../../components/injection.js";
import { TEST_START, VirtualClock } from "../clock.js";
import {
  TRANSPORT_CHANNEL,
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  type ChannelTransportApp,
  type SeenLookup,
  type SeenResume,
} from "./channel-transport-data.js";
import { pauseOf } from "./paused-execution-data.js";

/** The pause: a channel's approval, pending, in its tenant (what a transport looks up by the id or the message it carries). */
const ASKED: PauseRecord = {
  ...pauseOf(TRANSPORT_PAUSE),
  tenantId: TRANSPORT_TENANT,
  channel: TRANSPORT_CHANNEL,
};

/** Another open pause under the same message: which one an answer there means, nobody can say. */
const TWIN_PAUSE = "00000000000000000000000000000002";

/** Whether the store's filter selects the pause. */
const isSelected = (pause: PauseRecord, filter: PauseFilter): boolean =>
  filter.statuses.includes(pause.status) &&
  (filter.pauseId ?? pause.pauseId) === pause.pauseId &&
  (filter.channel ?? pause.channel) === pause.channel &&
  (filter.externalRef ?? pause.externalRef) === pause.externalRef;

/** The application's `Logger` of the contract: every entry kept, in order. */
class KeptLog extends Logger {
  constructor(private readonly entries: LogEntry[]) {
    super();
  }

  write(entry: LogEntry): void {
    this.entries.push(entry);
  }
}

/**
 * The application a `channelTransportContract` case gives its transport (#1520): one delegate pause of a tenanted
 * application, as `findChannelPauses` and `app.enqueueResume` answer for it. It records an answer as the core does — the first
 * one with the right tenant and an allowed actor, a second `PauseError.Closed`, another tenant's `PauseError.UnknownPause`,
 * the refused actor `PauseError.PermissionDenied`, and what `failWith` and `recordThenFailWith` name — and remembers every call it saw. Its pause has the
 * `externalRef` the harness's channel sent it with (`recordExternalRef`), so a transport binds an
 * answer to that card, and it `resolve`s the runtime services a listener or a poller reads: the `Clock`, a `Logger` that keeps
 * its entries (`logged`) and an in-memory `RateLimitRepository`.
 *
 * `channelTransportContract` gives every case one; a satellite's own tests build it the same way:
 * `new FakeTransportApp(clock)`.
 */
export class FakeTransportApp implements ChannelTransportApp {
  readonly #seen: SeenResume[] = [];
  readonly #lookups: SeenLookup[] = [];
  readonly #failures: Error[] = [];
  readonly #lateFailures: Error[] = [];
  #isForgotten = false;
  #channel = TRANSPORT_CHANNEL;
  #isInBuild = true;
  #hasTwin = false;
  readonly #logged: LogEntry[] = [];
  readonly #clock: Clock;
  #rateLimits: RateLimitRepository | undefined;
  #logger: Logger | undefined;

  /** The delivery ref the pause's channel recorded; none until the harness names it: the pause is found with none (fail closed). */
  #externalRef: string | undefined;

  /**
   * `clock`: the application's, as `resolve(Clock)` answers; a virtual one at the test epoch by default. `unansweredWhy`: an
   * instance whose recorded answers nobody continues, and why (`assertTakesChannelAnswers` refuses it).
   */
  constructor(
    clock: Clock = new VirtualClock(new Date(TEST_START)),
    options: { readonly unansweredWhy?: string } = {},
  ) {
    this.#clock = clock;
    const { unansweredWhy } = options;
    const pauses = {
      findPageByTenantId: (tenantId: string, filter: PauseFilter) =>
        this.#found({ tenantId, filter }),
      findPageOfAllTenants: (filter: PauseFilter) => this.#found({ filter }),
    };
    attachChannelSeam(this, () => ({
      pauses,
      hasTenantContext: true,
      unansweredWhy,
      goneChannelOf: ({ channel = "" }) =>
        this.#isInBuild ? undefined : goneChannel(channel, "the pause"),
    }));
  }

  /** The pause (and its twin) when the lookup selects it: asked through `TRANSPORT_CHANNEL`, unless it was moved. */
  #found(lookup: SeenLookup): Promise<PausePage> {
    this.#lookups.push(lookup);
    if (this.#isForgotten) return Promise.resolve({ pauses: [] });
    const { tenantId = TRANSPORT_TENANT, filter } = lookup;
    const pause: PauseRecord = {
      ...ASKED,
      externalRef: this.#externalRef,
      channel: this.#channel,
      ...(this.recorded.length === 0 ? {} : { status: PauseStatus.Resolved }),
    };
    if (tenantId !== TRANSPORT_TENANT) return Promise.resolve({ pauses: [] });
    const open = this.#hasTwin ? [pause, { ...pause, pauseId: TWIN_PAUSE }] : [pause];
    return Promise.resolve({ pauses: open.filter((one) => isSelected(one, filter)) });
  }

  /** The pause is gone, as after the retention removed it: no lookup finds it. */
  forgetPause(): void {
    this.#isForgotten = true;
  }

  /** The pause was asked through another channel: a lookup for this one's finds nothing. */
  moveToChannel(channel: string): void {
    this.#channel = channel;
    this.#isInBuild = true;
  }

  /** The pause was asked through a channel this build has no longer (renamed or removed), until `moveToChannel` names one it has. */
  renameChannelFrom(former: string): void {
    this.#channel = former;
    this.#isInBuild = false;
  }

  /** A second open pause has the same `externalRef`: a lookup by the message finds both. */
  addTwin(): void {
    this.#hasTwin = true;
  }

  /** The next `enqueueResume` fails with `error` and records nothing; one call each, in order. */
  failWith(error: Error): void {
    this.#failures.push(error);
  }

  /** The next answer that is recorded fails its `enqueueResume` with `error` all the same: as when the store's reply was lost after its write. */
  recordThenFailWith(error: Error): void {
    this.#lateFailures.push(error);
  }

  /** Records the ref the channel's `send` returned for the pause (what the core keeps as its `externalRef`). */
  recordExternalRef(externalRef: string): void {
    this.#externalRef = externalRef;
  }

  /** The entries the application's `Logger` was written. */
  get logged(): readonly LogEntry[] {
    return this.#logged;
  }

  /** The actor whose answers the target's `permitAnswer` refuses; until it is named, every answer is refused. */
  #refusedActorId: string | undefined;

  /** Names the actor the target refuses (the harness's unauthorized person, once it is built). */
  refuse(actorId: string): void {
    this.#refusedActorId = actorId;
  }

  /** Every answer the transport gave, in order. */
  get seen(): readonly SeenResume[] {
    return this.#seen;
  }

  /** The answers the application recorded (at most one: the pause has one answer). */
  get recorded(): readonly SeenResume[] {
    return this.#seen.filter((one) => one.isRecorded);
  }

  /** Every lookup of the pause the transport made. */
  get lookups(): readonly SeenLookup[] {
    return this.#lookups;
  }

  /** The `Clock`, the `Logger` and the `RateLimitRepository` of the application; any other token is a mistake of the test. */
  resolve<T>(token: Class<T>): T {
    if (token === (Clock as Class)) return this.#clock as T;
    if (token === (Logger as Class)) return this.#loggerOf() as T;
    if (token === (RateLimitRepository as Class)) return this.#rateLimitsOf() as T;
    throw new TypeError(
      `the contract's fake application resolves Clock, Logger and RateLimitRepository, not ${token.name}`,
    );
  }

  #loggerOf(): Logger {
    this.#logger ??= new KeptLog(this.#logged);
    return this.#logger;
  }

  #rateLimitsOf(): RateLimitRepository {
    this.#rateLimits ??= new InMemoryRateLimitRepository(
      this.#clock,
      applicationContextOf({
        name: "transport-contract-application",
        version: "1.0.0",
        instanceId: "transport-contract-instance",
        startedAt: this.#clock.now(),
      }),
      new InMemoryDatabase(),
    );
    return this.#rateLimits;
  }

  /** Records as the core does: refused for another tenant or id, for the refused actor, and once recorded, a second one is `Closed`. */
  enqueueResume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown> {
    const refusal = this.#failures.shift() ?? this.#refusalOf(request, options);
    this.#seen.push({ request, options, isRecorded: refusal === undefined });
    const failure = refusal ?? this.#lateFailures.shift();
    return failure === undefined ? Promise.resolve({}) : Promise.reject(failure);
  }

  /** Why the core would refuse this answer; `undefined` when it records it. */
  #refusalOf(request: ResumeRequest, options: ResumeOptions | undefined): Error | undefined {
    const key = pauseKeyOf(TRANSPORT_TENANT, TRANSPORT_PAUSE);
    if (request.pauseId !== TRANSPORT_PAUSE || options?.tenantId !== TRANSPORT_TENANT)
      return new PauseError.UnknownPause({ message: "the tenant has no such pause" });
    const actor: unknown = Reflect.get(options, "actor");
    const id: unknown =
      typeof actor === "object" && actor !== null ? Reflect.get(actor, "id") : undefined;
    if (typeof id !== "string" || this.#refusedActorId === undefined || id === this.#refusedActorId)
      return new PauseError.PermissionDenied({ message: `pause ${key}: the answer is refused` });
    if (this.recorded.length > 0)
      return new PauseError.Closed({
        pauseId: TRANSPORT_PAUSE,
        tenantId: TRANSPORT_TENANT,
        reason: PauseClosedReason.Answered,
      });
    return undefined;
  }
}
