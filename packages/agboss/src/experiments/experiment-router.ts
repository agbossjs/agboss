import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import { MAX_CONCURRENT_SHADOWS_DEFAULT } from "./defaults.js";
import type { ExperimentRecord, ExperimentVariantRecord, StickyPinKey } from "./record.js";
import { unitOfSubject, variantOfSubject } from "./slot-ring.js";
import { CONTROL, ExperimentMode, type StickyBy } from "./types.js";

/** Who is being routed: the caller of a root execution. */
export interface RoutedSubject {
  readonly tenantId: string;
  readonly workflow: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  readonly executionId: string;
}

/** Where a root runs when an experiment sends it off control: its experiment and variant, and what the variant runs. */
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
}

export interface ExperimentRouterDeps {
  readonly repository: ExperimentRepository;
  readonly now: () => Date;
}

/** The most experiments of one workflow a router looks at. */
const LISTED = 50;

const isOpen = (variant: ExperimentVariantRecord): boolean =>
  variant.status === "active" || variant.status === "ready-to-promote";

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

/**
 * Routes a root execution through the online experiments of its workflow (#1665, ADR-0048). The first assignment of a subject
 * — a thread, an owner or a tenant, as the experiment says — is its slot's owner on the ring and is pinned (control too), so a
 * later reweight never moves a conversation; a pin whose variant was aborted answers control. An execution is a subject of its
 * own that never comes back: it is not pinned, its slot alone answers.
 */
export class ExperimentRouter {
  constructor(private readonly deps: ExperimentRouterDeps) {}

  /** The variant `subject` runs on, or `undefined` for control. The oldest active split experiment of the workflow decides. */
  async assign(subject: RoutedSubject): Promise<Assignment | undefined> {
    const [record] = (await this.#active(subject)).filter(
      (one) => one.mode !== ExperimentMode.ShadowMirror,
    );
    if (record === undefined) return undefined;
    const key = {
      tenantId: subject.tenantId,
      experimentId: record.experimentId,
      ...stickyKeyOf(record, subject),
    };
    const slotted = variantOfSubject(record.slotMap, record.salt, key.subjectKey);
    const variantId =
      key.kind === "execution" ? slotted : await this.#pinned(key, slotted, subject);
    if (variantId === CONTROL) return undefined;
    const variant = record.variants.find((one) => one.variantId === variantId);
    return variant !== undefined && isOpen(variant) ? assignmentOf(record, variant) : undefined;
  }

  /** The variant `key` is pinned to: `slotted`, unless a pin was written before. */
  async #pinned(key: StickyPinKey, slotted: string, subject: RoutedSubject): Promise<string> {
    const { repository, now } = this.deps;
    const kept =
      (await repository.findPin(key)) ??
      (await repository.pin({
        ...key,
        variantId: slotted,
        threadId: subject.threadId,
        ownerId: subject.ownerId,
        createdAt: now(),
      }));
    return kept.variantId;
  }

  /**
   * The shadow variants this execution is mirrored into: each open variant of an active `ShadowMirror` experiment whose own point
   * of the execution falls under its `mirrorBps`, in the order of the variants. The cap is for whoever queues them.
   */
  async mirrors(subject: RoutedSubject): Promise<readonly MirrorAssignment[]> {
    const active = await this.#active(subject);
    return active
      .filter((record) => record.mode === ExperimentMode.ShadowMirror)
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
          })),
      );
  }

  #active(subject: RoutedSubject): Promise<readonly ExperimentRecord[]> {
    return this.deps.repository.list({
      workflow: subject.workflow,
      tenantId: subject.tenantId,
      status: "active",
      limit: LISTED,
    });
  }
}
