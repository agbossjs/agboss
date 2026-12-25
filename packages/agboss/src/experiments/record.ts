import type {
  CreateExperimentInput,
  ExperimentStatus,
  ExperimentVariantSpec,
  StickyBy,
  VariantStatus,
} from "./types.js";

/** One variant as the store keeps it: what was asked for and where it stands. */
export interface ExperimentVariantRecord extends ExperimentVariantSpec {
  readonly status: VariantStatus;
  /** Since when it has its weight, once a reweight or a step moved it or it was added later; else since the experiment began. */
  readonly weightedAt?: Date | undefined;
}

/**
 * One experiment as `ExperimentRepository` keeps it (#1665): the input it was made from, the variants' state, the ring
 * (`slotMap`, one entry per slot: `"control"` or a `variantId`) and a `version` every write moves by one, so two
 * writers never overwrite each other.
 */
export interface ExperimentRecord extends Omit<CreateExperimentInput, "variants" | "stickyBy"> {
  readonly experimentId: string;
  readonly stickyBy: StickyBy;
  readonly variants: readonly ExperimentVariantRecord[];
  /** Seeds the ring's first shuffle: the same salt and weights make the same ring. */
  readonly salt: string;
  readonly slotMap: readonly string[];
  readonly status: ExperimentStatus;
  /** Moves by one on every `replace`; `1` when created. */
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** When the experiment ended: aborted, or a promoted one closed (its winner serves until then). */
  readonly endedAt?: Date | undefined;
  /** When a finished experiment and its pins may go; `undefined` while it runs. */
  readonly expiresAt?: Date | undefined;
}

/** What `replace` answers: the stored record, or the one that stood in its way. */
export type ExperimentReplaceOutcome =
  | { readonly replaced: true; readonly record: ExperimentRecord }
  | { readonly replaced: false; readonly current: ExperimentRecord | undefined };

/** Which experiments `list` returns: the ones that apply to a tenant's workflow, oldest first. */
export interface ExperimentQuery {
  readonly workflow?: string | undefined;
  /** The experiments of this tenant and the ones of `"*"`. */
  readonly tenantId?: string | undefined;
  /** Only the experiments in one of these; omitted: in any. */
  readonly statuses?: readonly ExperimentStatus[] | undefined;
  /** Only the ones behind this record in the order: the next page after it. */
  readonly after?: Pick<ExperimentRecord, "createdAt" | "experimentId"> | undefined;
  readonly limit: number;
}

/** What a subject's assignment is kept by. */
export interface StickyPinKey {
  readonly tenantId: string;
  readonly experimentId: string;
  readonly kind: StickyBy;
  /** The thread, owner, tenant or execution id the experiment is sticky by. */
  readonly subjectKey: string;
}

/**
 * A subject's first assignment: its variant, and the thread and owner an erasure reaches it by. A thread's pin names both; an
 * owner's names its owner and no thread (an erasure of one thread does not move the owner's others); a tenant's names neither.
 */
export interface StickyPin extends StickyPinKey {
  readonly variantId: string;
  readonly threadId?: string | undefined;
  readonly ownerId?: string | undefined;
  readonly createdAt: Date;
}

/** The tree a pin is written for: its root, and the owner and thread it is (or is about to be) started for. */
export interface PinSource {
  readonly rootExecutionId: string;
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
}

/** What `pin` answers: the pin that is kept, or `erased` — nothing written — when an erasure covers the source or its fence row is collected. */
export type StickyPinOutcome =
  { readonly kind: "pinned"; readonly pin: StickyPin } | { readonly kind: "erased" };
