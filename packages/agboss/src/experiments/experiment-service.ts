import { randomUUID } from "node:crypto";
import { withinChange } from "../core/made-change.js";
import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import type { Milliseconds } from "../units/index.js";
import { TTL_DEFAULT } from "./defaults.js";
import {
  ExperimentConflictError,
  ExperimentNotFoundError,
  ExperimentStateError,
} from "./errors.js";
import {
  abortedRecord,
  closedRecord,
  isEnded,
  isServing,
  promotedRecord,
  reweightedRecord,
  steppedRecord,
} from "./experiment-changes.js";
import { parsedChange, parsedInput, type ExperimentReweight } from "./create-schema.js";
import { activeVariant, checkedInput, checkedUnmonitored } from "./experiment-input.js";
import { UNMONITORED, type Monitored } from "./monitored.js";
import { markedRecord } from "./readiness.js";
import type { ExperimentRecord } from "./record.js";
import { allocated } from "./slot-ring.js";
import { ExperimentMode, type CreateExperimentInput } from "./types.js";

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
  /**
   * What the `ExperimentMonitor` of some instance watches now. What only it does (a guardrail, a split's spend cap, a promotion by
   * itself) is refused while it does not: it would be kept and never act. Default: nothing is watched.
   */
  readonly monitored?: (() => Promise<Monitored>) | undefined;
  /** How often a compare-and-set that lost is read and decided again; default 5. */
  readonly maxAttempts?: number | undefined;
}

/** The most promoted experiments of a workflow one creation looks at. */
const PROMOTED_READ = 1_000;

/** A change to an experiment: a pure function of the record read, so a lost write is decided again on the winner's record. */
type Change = (record: ExperimentRecord) => ExperimentRecord;

/** The experiment's online changes (#1665, ADR-0048): every one a compare-and-set on the stored version. */
export class ExperimentService {
  constructor(private readonly deps: ExperimentServiceDeps) {}

  async create(given: CreateExperimentInput): Promise<ExperimentRecord> {
    const input = parsedInput(given);
    checkedInput(input);
    checkedUnmonitored(input, await this.#monitored());
    await this.#checkedProfiles([input.control, ...input.variants]);
    await this.#assertUnserved(input);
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
      throw new ExperimentConflictError({
        message: `[experiment.conflict] the experiment id ${record.experimentId} is taken`,
      });
    return record;
  }

  /** New weights for open variants and new variants; slots move only to and from control. */
  async reweight(experimentId: string, given: ExperimentReweight): Promise<ExperimentRecord> {
    const change = parsedChange(given);
    await this.#checkedProfiles(change.addVariants ?? []);
    const monitored = await this.#monitored();
    return this.#changed(experimentId, (record) => {
      checkedUnmonitored({ mode: record.mode, variants: change.addVariants ?? [] }, monitored);
      return reweightedRecord(record, change, this.deps.now());
    });
  }

  #monitored(): Promise<Monitored> {
    return this.deps.monitored?.() ?? Promise.resolve(UNMONITORED);
  }

  /** The variant to the next of its `stepsBps`; with `fromBps`, only while it still has that weight. */
  step(experimentId: string, variantId: string, fromBps?: number): Promise<ExperimentRecord> {
    return this.#changed(experimentId, (record) =>
      steppedRecord(record, variantId, this.deps.now(), fromBps),
    );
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
    await withinChange(() => this.deps.release(experimentId, variantId));
    return record;
  }

  /** Marks a variant fit to promote, for an operator's gate; nothing is written when it is already marked, or has another weight than `fromBps`. */
  markReady(experimentId: string, variantId: string, fromBps: number): Promise<ExperimentRecord> {
    return this.#changed(experimentId, (current) =>
      markedRecord(current, variantId, true, fromBps),
    );
  }

  /** Takes the mark back: the figures do not carry it any more. */
  withdrawReady(experimentId: string, variantId: string): Promise<ExperimentRecord> {
    return this.#changed(experimentId, (current) => markedRecord(current, variantId, false));
  }

  /** Aborts every variant something is sent to: the open ones, and a winner that serves. */
  async abort(experimentId: string): Promise<ExperimentRecord> {
    const record = await this.#changed(experimentId, (current) =>
      current.variants.reduce(
        (next, variant) =>
          isServing(current, variant)
            ? abortedRecord(next, variant.variantId, "operator", this.deps.now())
            : next,
        current,
      ),
    );
    await withinChange(() => this.deps.release(experimentId));
    return record;
  }

  /**
   * Promotes one variant: every root goes to it until the experiment is closed, the others are aborted and their queued roots
   * released. Of a shadow mirror only the decision is kept, and whatever is still queued for it is dropped. With `fromBps`, only
   * while the variant still has that weight: else nothing is written or released, and the record that stands is answered.
   */
  async promote(
    experimentId: string,
    variantId: string,
    fromBps?: number,
  ): Promise<ExperimentRecord> {
    const record = await this.#changed(experimentId, (current) =>
      promotedRecord(current, variantId, this.deps.now(), fromBps),
    );
    if (record.status !== "promoted") return record;
    await withinChange(async () => {
      if (isEnded(record)) await this.deps.release(experimentId);
      else
        for (const variant of record.variants)
          if (variant.variantId !== variantId)
            await this.deps.release(experimentId, variant.variantId);
    });
    return record;
  }

  /** Fails closed on a profile no instance could run: nothing is written then. */
  async #checkedProfiles(
    named: readonly { readonly profile?: string | undefined }[],
  ): Promise<void> {
    await this.deps.validateProfiles?.(named.flatMap(({ profile }) => profile ?? []));
  }

  /** Ends a promoted experiment: its winner is the default in code by now; what is queued for it still runs on it. */
  close(experimentId: string): Promise<ExperimentRecord> {
    return this.#changed(experimentId, (current) => closedRecord(current, this.deps.now()));
  }

  /** Throws when a promoted winner still serves the workflow in a scope of the new split: its control would not be the code's default. */
  async #assertUnserved({ workflow, tenantScope, mode }: CreateExperimentInput): Promise<void> {
    if (mode === ExperimentMode.ShadowMirror) return;
    const all = tenantScope === "*";
    const promoted = await this.deps.repository.list({
      ...{ workflow, statuses: ["promoted"], limit: PROMOTED_READ },
      tenantId: all ? undefined : tenantScope,
    });
    const serving = promoted.find((record) => !isEnded(record));
    if (serving !== undefined)
      throw new ExperimentStateError({
        message: `[experiment.state] experiment ${serving.experimentId} is promoted and still serves ${workflow}: close it once its winner is the default`,
      });
  }

  /** Reads, changes and writes until the write is the first of its version; the record that landed. */
  async #changed(experimentId: string, change: Change): Promise<ExperimentRecord> {
    const { repository } = this.deps;
    let current = await repository.find(experimentId);
    for (let attempt = 0; attempt < (this.deps.maxAttempts ?? 5); attempt += 1) {
      if (current === undefined)
        throw new ExperimentNotFoundError({
          message: `[experiment.not-found] no experiment ${experimentId}`,
        });
      const next = change(current);
      if (next === current) return current;
      const outcome = await repository.replace(
        { ...next, updatedAt: this.deps.now() },
        current.version,
      );
      if (outcome.replaced) return outcome.record;
      current = outcome.current;
    }
    throw new ExperimentConflictError({
      message: `[experiment.conflict] experiment ${experimentId} kept changing: nothing was written`,
    });
  }
}
