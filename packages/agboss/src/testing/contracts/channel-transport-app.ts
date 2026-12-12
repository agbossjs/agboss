import type { Page } from "../../app/page.js";
import type { ListedPause, PausesQuery, ResumeOptions, ResumeRequest } from "../../app/types.js";
import { PauseError } from "../../core/error-families/pause-errors.js";
import { PauseClosedReason, PauseKind, PauseStatus } from "../../infrastructure/pause-record.js";
import { pauseKeyOf } from "../../infrastructure/pause-key.js";
import { PauseRespondent } from "../../pause/respondent.js";
import {
  type ChannelTransportScope,
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  type ChannelTransportApp,
  type SeenResume,
} from "./channel-transport-data.js";

/**
 * The application a `channelTransportContract` case gives its transport (#1520): one delegate pause of a tenanted
 * application, as `app.listPauses` and `app.resume` answer for it. It answers a resume as the core does — the first one
 * with the right tenant and an allowed actor recorded, a second `PauseError.Closed`, another tenant's
 * `PauseError.UnknownPause`, the refused actor `PauseError.PermissionDenied` — and remembers every call it saw.
 */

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

export class FakeTransportApp implements ChannelTransportApp {
  readonly #seen: SeenResume[] = [];
  readonly #queries: ((PausesQuery & ChannelTransportScope) | undefined)[] = [];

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

  listPauses(query?: PausesQuery & ChannelTransportScope): Promise<Page<ListedPause>> {
    this.#queries.push(query);
    const scoped = query?.allTenants === true || query?.tenantId === TRANSPORT_TENANT;
    const matches = scoped && (query?.pauseId === undefined || query.pauseId === TRANSPORT_PAUSE);
    return Promise.resolve({ items: matches ? [LISTED] : [] });
  }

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
