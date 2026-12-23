import { randomUUID } from "node:crypto";
import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import type { Milliseconds } from "../units/index.js";
import { TTL_DEFAULT } from "./defaults.js";
import { ExperimentConflictError, ExperimentNotFoundError } from "./errors.js";
import {
  abortedRecord,
  isOpen,
  promotedRecord,
  readyRecord,
  reweightedRecord,
} from "./experiment-changes.js";
import { activeVariant, checkedInput } from "./experiment-input.js";
import type { ExperimentRecord } from "./record.js";
import { allocated } from "./slot-ring.js";
import { ExperimentMode, type CreateExperimentInput, type ExperimentVariantSpec } from "./types.js";

export interface ExperimentServiceDeps {
  readonly repository: ExperimentRepository;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly newSalt?: (() => string) | undefined;
  /** Releases the queued roots of an experiment (of one variant, with its id): `RootExecutionQueueRepository.releasePinnedBuildForExperiment`. */
  readonly release: (experimentId: string, variantId?: string) => Promise<number>;
  /** Throws when a profile a variant or the control names cannot be run: asked before an experiment or a variant is activated. */
  readonly validateProfiles?: ((profiles: readonly string[]) => Promise<void>) | undefined;
  /** `retention.experiments`: how long an experiment that names no `ttl` stays after it ended; default 30 days. */
  readonly ttl?: Milliseconds | undefined;
  /** How often a compare-and-set that lost is read and decided again; default 5. */
  readonly maxAttempts?: number | undefined;
}

/** A change to an experiment: a pure function of the record read, so a lost write is decided again on the winner's record. */
type Change = (record: ExperimentRecord) => ExperimentRecord;

/** The experiment's online changes (#1665, ADR-0048): every one a compare-and-set on the stored version. */
export class ExperimentService {
  constructor(private readonly deps: ExperimentServiceDeps) {}

  async create(input: CreateExperimentInput): Promise<ExperimentRecord> {
    checkedInput(input);
    await this.#checkedProfiles([input.control, ...input.variants]);
    const now = this.deps.now();
    const salt = this.deps.newSalt?.() ?? randomUUID();
    const weights = Object.fromEntries(
      input.variants.map((variant) => [variant.variantId, variant.weightBps]),
    );
    const record: ExperimentRecord = {
      ...input,
      experimentId: this.deps.newId(),
      stickyBy: input.stickyBy ?? "thread",
      // kept on the record: whichever instance ends the experiment counts the same retention
      ttl: input.ttl ?? this.deps.ttl ?? TTL_DEFAULT,
      variants: input.variants.map(activeVariant),
      salt,
      slotMap: allocated(salt, input.mode === ExperimentMode.ShadowMirror ? {} : weights),
      status: "active",
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    if (!(await this.deps.repository.create(record)))
      throw new ExperimentConflictError(
        `[experiment.conflict] the experiment id ${record.experimentId} is taken`,
      );
    return record;
  }

  /** New weights for open variants and new variants; slots move only to and from control. */
  async reweight(
    experimentId: string,
    change: {
      readonly weights?: Readonly<Record<string, number>>;
      readonly addVariants?: readonly ExperimentVariantSpec[];
    },
  ): Promise<ExperimentRecord> {
    await this.#checkedProfiles(change.addVariants ?? []);
    return this.#changed(experimentId, (record) => reweightedRecord(record, change));
  }

  /** Aborts one variant: weight 0, its slots to control, its queued roots released; repeated, it releases again and writes nothing. */
  async abortVariant(
    experimentId: string,
    variantId: string,
    by: "operator" | "guardrail",
  ): Promise<ExperimentRecord> {
    const record = await this.#changed(experimentId, (current) =>
      abortedRecord(current, variantId, by, this.deps.now()),
    );
    await this.deps.release(experimentId, variantId);
    return record;
  }

  /** Marks a variant fit to promote, for an operator's gate; nothing is written when it is already marked. */
  markReady(experimentId: string, variantId: string): Promise<ExperimentRecord> {
    return this.#changed(experimentId, (current) => readyRecord(current, variantId));
  }

  /** Aborts every open variant. */
  async abort(experimentId: string): Promise<ExperimentRecord> {
    const record = await this.#changed(experimentId, (current) =>
      current.variants.reduce(
        (next, variant) =>
          isOpen(variant)
            ? abortedRecord(next, variant.variantId, "operator", this.deps.now())
            : next,
        current,
      ),
    );
    await this.deps.release(experimentId);
    return record;
  }

  /** Promotes one variant to the whole ring; the others are aborted and their queued roots released. */
  async promote(experimentId: string, variantId: string): Promise<ExperimentRecord> {
    let released: readonly string[] = [];
    const record = await this.#changed(experimentId, (current) => {
      const next = promotedRecord(current, variantId, this.deps.now());
      released = current.variants
        .filter((variant) => isOpen(variant) && variant.variantId !== variantId)
        .map((variant) => variant.variantId);
      return next;
    });
    for (const id of released) await this.deps.release(experimentId, id);
    return record;
  }

  /** Fails closed on a profile no instance could run: nothing is written then. */
  async #checkedProfiles(
    named: readonly { readonly profile?: string | undefined }[],
  ): Promise<void> {
    await this.deps.validateProfiles?.(named.flatMap(({ profile }) => profile ?? []));
  }

  /** Reads, changes and writes until the write is the first of its version; the record that landed. */
  async #changed(experimentId: string, change: Change): Promise<ExperimentRecord> {
    const { repository } = this.deps;
    let current = await repository.find(experimentId);
    for (let attempt = 0; attempt < (this.deps.maxAttempts ?? 5); attempt += 1) {
      if (current === undefined)
        throw new ExperimentNotFoundError(`[experiment.not-found] no experiment ${experimentId}`);
      const next = change(current);
      if (next === current) return current;
      const outcome = await repository.replace(
        { ...next, updatedAt: this.deps.now() },
        current.version,
      );
      if (outcome.replaced) return outcome.record;
      current = outcome.current;
    }
    throw new ExperimentConflictError(
      `[experiment.conflict] experiment ${experimentId} kept changing: nothing was written`,
    );
  }
}
