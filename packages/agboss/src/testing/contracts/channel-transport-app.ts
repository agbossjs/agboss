import type { Page } from "../../app/page.js";
import type { ListedPause, PausesQuery, ResumeOptions, ResumeRequest } from "../../app/types.js";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { PauseClosedReason, PauseKind, PauseStatus } from "../../infrastructure/pause-record.js";
import { pauseKeyOf } from "../../infrastructure/pause-key.js";
import { PauseRespondent } from "../../pause/respondent.js";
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
  type ChannelTransportScope,
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  type ChannelTransportApp,
  type SeenResume,
} from "./channel-transport-data.js";

/** The listed pause: a channel's approval, pending, with its tenant (what a transport looks up by the id it carries). */
const LISTED: ListedPause = {
  pauseId: TRANSPORT_PAUSE,
  pauseKey: pauseKeyOf(TRANSPORT_TENANT, TRANSPORT_PAUSE),
  tenantId: TRANSPORT_TENANT,
  kind: PauseKind.Approval,
  respondent: PauseRespondent.Delegate,
  step: "clerk-agent",
  target: "refund-tool-approval",
  channel: "refund-approval-channel",
  input: { amount: 10 },
  trail: [],
  childExecutionId: undefined,
  itemIndex: undefined,
  status: PauseStatus.Pending,
  rootExecutionId: "root-1",
  threadId: "thread-1",
  askedAt: new Date("2026-01-05T09:00:00.000Z"),
};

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
 * application, as `app.listPauses` and `app.resume` answer for it. It answers a resume as the core does — the first one
 * with the right tenant and an allowed actor recorded, a second `PauseError.Closed`, another tenant's
 * `PauseError.UnknownPause`, the refused actor `PauseError.PermissionDenied` — and remembers every call it saw. It
 * lists the pause with the `externalRef` the harness's channel sent it with (`recordExternalRef`), so a transport binds an
 * answer to that card, and `resolve`s the runtime services a listener or a poller reads: the `Clock`, a `Logger` that keeps
 * its entries (`logged`) and an in-memory `RateLimitRepository`.
 *
 * `channelTransportContract` gives every case one; a satellite's own tests build it the same way:
 * `new FakeTransportApp(clock)`.
 */
export class FakeTransportApp implements ChannelTransportApp {
  readonly #seen: SeenResume[] = [];
  readonly #queries: ((PausesQuery & ChannelTransportScope) | undefined)[] = [];
  readonly #logged: LogEntry[] = [];
  readonly #clock: Clock;
  #rateLimits: RateLimitRepository | undefined;
  #logger: Logger | undefined;

  /** The delivery ref the pause's channel recorded; none until the harness names it: the pause lists with none (fail closed). */
  #externalRef: string | undefined;

  /** `clock`: the application's, as `resolve(Clock)` answers; a virtual one at the test epoch by default. */
  constructor(clock: Clock = new VirtualClock(new Date(TEST_START))) {
    this.#clock = clock;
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

  /** Every resume the transport made, in order. */
  get seen(): readonly SeenResume[] {
    return this.#seen;
  }

  /** The resumes the application recorded (at most one: the pause has one answer). */
  get recorded(): readonly SeenResume[] {
    return this.#seen.filter((one) => one.isRecorded);
  }

  /** Every listing the transport asked for. */
  get queries(): readonly ((PausesQuery & ChannelTransportScope) | undefined)[] {
    return this.#queries;
  }

  /** The contract's pause when `query` names its tenant (or every tenant) and its id or no id; with the recorded `externalRef`. */
  listPauses(query?: PausesQuery & ChannelTransportScope): Promise<Page<ListedPause>> {
    this.#queries.push(query);
    const scoped = query?.allTenants === true || query?.tenantId === TRANSPORT_TENANT;
    const matches = scoped && (query.pauseId === undefined || query.pauseId === TRANSPORT_PAUSE);
    const pause: ListedPause =
      this.#externalRef === undefined ? LISTED : { ...LISTED, externalRef: this.#externalRef };
    return Promise.resolve({ items: matches ? [pause] : [] });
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

  /** Answers as the core does: refused for another tenant or id, for the refused actor, and once recorded, a second one is `Closed`. */
  resume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown> {
    const refusal = this.#refusalOf(request, options);
    this.#seen.push({ request, options, isRecorded: refusal === undefined });
    return refusal === undefined ? Promise.resolve({}) : Promise.reject(refusal);
  }

  /** Why the core would refuse this resume; `undefined` when it records it. */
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
