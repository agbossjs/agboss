import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import type { Milliseconds } from "../units/index.js";
import { MAX_CONCURRENT_SHADOWS_DEFAULT, SHADOW_QUEUE_TTL_DEFAULT } from "./defaults.js";
import { isEnded, isOpen, isServing, isSplit } from "./experiment-changes.js";
import type {
  ExperimentRecord,
  ExperimentVariantRecord,
  StickyPin,
  StickyPinKey,
} from "./record.js";
import { unitOfSubject, variantOfSubject } from "./slot-ring.js";
import { CONTROL, type ExperimentMode, type StickyBy } from "./types.js";

/** Who is being routed: the caller of a root execution. */
export interface RoutedSubject {
  readonly tenantId: string;
  readonly workflow: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  readonly executionId: string;
}

/** Where a root of an experiment runs: its experiment and arm (`"control"` or a variant), and what a variant runs; control names neither. */
export interface Assignment {
  readonly experimentId: string;
  readonly variantId: string;
  readonly mode: ExperimentMode;
  readonly profile?: string | undefined;
  readonly buildId?: string | undefined;
}

/** A shadow variant an execution is mirrored into, with the cap its experiment puts on the shadows queued and running at once. */
export interface MirrorAssignment extends Assignment {
  readonly maxConcurrentShadows: number;
  /** How long one may wait for a worker. */
  readonly shadowQueueTtl: Milliseconds;
}

export interface ExperimentRouterDeps {
  readonly repository: ExperimentRepository;
  readonly now: () => Date;
}

/** The most experiments of one workflow a router looks at. */
const LISTED = 50;

const assignmentOf = (record: ExperimentRecord, variant: ExperimentVariantRecord): Assignment => ({
  experimentId: record.experimentId,
  variantId: variant.variantId,
  mode: record.mode,
  profile: variant.profile,
  buildId: variant.buildId,
});

/** What the experiment is sticky by for `subject`: an owner-sticky experiment with no owner sticks by the thread. */
function stickyKeyOf(
  record: ExperimentRecord,
  subject: RoutedSubject,
): Pick<StickyPinKey, "kind" | "subjectKey"> {
  const by: StickyBy =
    record.stickyBy === "owner" && subject.ownerId === undefined ? "thread" : record.stickyBy;
  const keys = {
    thread: subject.threadId,
    owner: subject.ownerId ?? subject.threadId,
    tenant: subject.tenantId,
    execution: subject.executionId,
  };
  return { kind: by, subjectKey: keys[by] };
}

/** The arm of control: the root runs as it would without the experiment, and is counted for it. */
const controlOf = (record: ExperimentRecord): Assignment => ({
  experimentId: record.experimentId,
  variantId: CONTROL,
  mode: record.mode,
  profile: undefined,
  buildId: undefined,
});

/** What an erasure reaches a pin by: a thread's by its thread and owner, an owner's by its owner alone, a tenant's by the tenant. */
const reachOf = (
  kind: StickyBy,
  { threadId, ownerId }: RoutedSubject,
): Pick<StickyPin, "threadId" | "ownerId"> => ({
  threadId: kind === "thread" ? threadId : undefined,
  ownerId: kind === "tenant" ? undefined : ownerId,
});

/**
 * Routes a root execution through the online experiments of its workflow (#1665, ADR-0048). The first assignment of a subject
 * — a thread, an owner or a tenant, as the experiment says — is its slot's owner on the ring and is pinned (control too), so a
 * later reweight never moves a conversation; a pin whose variant was aborted answers control. An execution is a subject of its
 * own that never comes back: it is not pinned, its slot alone answers.
 */
export class ExperimentRouter {
  constructor(private readonly deps: ExperimentRouterDeps) {}

  /**
   * The arm `subject` runs in: a variant, or control. `undefined` when it is in no experiment — none is open for its workflow, its
   * variant was aborted (it had some of the variant, so it is no run of control either), or an erasure covers it. The oldest split
   * experiment of the workflow that is not over decides; a promoted one sends every root to its winner until it is closed.
   */
  async assign(subject: RoutedSubject): Promise<Assignment | undefined> {
    const record = (await this.#listed(subject)).find((one) => isSplit(one) && !isEnded(one));
    if (record === undefined) return undefined;
    const winner = record.variants.find((variant) => variant.status === "promoted");
    if (winner !== undefined) return assignmentOf(record, winner);
    const key = {
      tenantId: subject.tenantId,
      experimentId: record.experimentId,
      ...stickyKeyOf(record, subject),
    };
    const slotted = variantOfSubject(record.slotMap, record.salt, key.subjectKey);
    const variantId =
      key.kind === "execution" ? slotted : await this.#pinned(key, slotted, subject);
    if (variantId === CONTROL) return controlOf(record);
    const variant = record.variants.find((one) => one.variantId === variantId);
    return variant !== undefined && isServing(record, variant)
      ? assignmentOf(record, variant)
      : undefined;
  }

  /** The variant `key` is pinned to: `slotted`, unless a pin was written before; `undefined` when an erasure covers the subject. */
  async #pinned(
    key: StickyPinKey,
    slotted: string,
    subject: RoutedSubject,
  ): Promise<string | undefined> {
    const { repository, now } = this.deps;
    const kept = await repository.findPin(key);
    if (kept !== undefined) return kept.variantId;
    const written = await repository.pin(
      { ...key, ...reachOf(key.kind, subject), variantId: slotted, createdAt: now() },
      {
        rootExecutionId: subject.executionId,
        threadId: subject.threadId,
        ownerId: subject.ownerId,
      },
    );
    return written.kind === "pinned" ? written.pin.variantId : undefined;
  }

  /**
   * The shadow variants this execution is mirrored into: each open variant of an active `ShadowMirror` experiment whose own point
   * of the execution falls under its `mirrorBps`, in the order of the variants. The cap is for whoever queues them.
   */
  async mirrors(subject: RoutedSubject): Promise<readonly MirrorAssignment[]> {
    const listed = await this.#listed(subject);
    return listed
      .filter((record) => !isSplit(record) && record.status === "active")
      .flatMap((record) =>
        record.variants
          .filter(
            (variant) =>
              isOpen(variant) &&
              unitOfSubject(record.salt, variant.variantId, subject.executionId) <
                variant.weightBps,
          )
          .map((variant) => ({
            ...assignmentOf(record, variant),
            maxConcurrentShadows: record.maxConcurrentShadows ?? MAX_CONCURRENT_SHADOWS_DEFAULT,
            shadowQueueTtl: record.shadowQueueTtl ?? SHADOW_QUEUE_TTL_DEFAULT,
          })),
      );
  }

  /** The experiments of the subject's workflow that decide or serve, oldest first. */
  #listed(subject: RoutedSubject): Promise<readonly ExperimentRecord[]> {
    return this.deps.repository.list({
      workflow: subject.workflow,
      tenantId: subject.tenantId,
      statuses: ["active", "promoted"],
      limit: LISTED,
    });
  }
}
