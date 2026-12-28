import { hasPrimary } from "../application/canary.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  DroppedSlot,
  ScheduleBuild,
  ScheduleDefinition,
  ScheduleRecord,
  ScheduleRepository,
} from "../infrastructure/schedule.repository.js";
import type { BuildRef, LiveBuild } from "../turns/index.js";
import { minutes, type Milliseconds } from "../units/index.js";
import { countOfRest } from "./slot-rest.js";

/**
 * A worker keeps the store's schedules at what its build declares (#1615): once when it starts, again whenever a row of its
 * own is missing or another build's. The highest build with a live worker that is no canary owns the rows. After a rollback the newer build
 * has none left, and the older one takes its schedules back with its own definitions — a warning, and `takeover` on the row.
 */

/** How often a schedule the store refused (its tenant was erased) is declared again: the tenant may have been readmitted. */
export const RETRY_REFUSED_EVERY: Milliseconds = minutes(1);

/** What the sync asks of the instance's build. */
export interface ScheduleBuildFacts {
  readonly application: string;
  /** `undefined` before the build registered: nothing is declared then. */
  ref(): BuildRef | undefined;
  /**
   * The builds with a live worker, this instance's own among them, and how many of its workers are canaries (#1665).
   */
  liveBuilds(): Promise<readonly LiveBuild[]>;
}

export interface ScheduleSyncParts {
  readonly builds: ScheduleBuildFacts;
  readonly store: Pick<ScheduleRepository, "declare" | "list">;
  /** The names of the declared schedules. */
  readonly names: readonly string[];
  /** The definitions as of now: asked only when they are written. */
  readonly definitions: () => Promise<readonly ScheduleDefinition[]>;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** Told how many slots of a schedule a declaration dropped, when that is known. */
  readonly onDropped?: ((schedule: string, count: number) => void) | undefined;
}

const named = ({ buildId, buildSequence }: ScheduleBuild): string =>
  `${buildId} (sequence ${String(buildSequence)})`;

const isBuiltBy = ({ build }: ScheduleRecord, own: ScheduleBuild): boolean =>
  build?.buildId === own.buildId && build.buildSequence === own.buildSequence;

/** Slots a declaration dropped: the first by name, those after it by their number, or by their span when that is not known. */
function toldDropped(
  { log, onDropped }: Pick<ScheduleSyncParts, "log" | "onDropped">,
  slots: DroppedSlot,
  own: ScheduleBuild,
): void {
  const { schedule, tenantId, slotAt, rest } = slots;
  const after = countOfRest(slotAt, rest);
  // Stryker disable next-line StringLiteral: when rest is undefined after is 0 so until is unused; when defined toISOString returns a string
  const until = rest?.until.toISOString() ?? "";
  const others =
    after === undefined
      ? `, and those after it up to ${until}, of a cadence this build cannot read (${rest?.cadence ?? ""}): how many is not known,`
      : after === 0
        ? ""
        : ` and the ${String(after)} after it, up to ${until},`;
  log.warn(
    "schedule.slot-dropped",
    `${schedule}: its slot of ${slotAt.toISOString()}${others} for tenant ${tenantId} had come and does not fire: build ${named(own)} disabled the schedule, moved it or gave it other slots or another policy before anyone looked`,
    { tenantId, attributes: { schedule, ...(after === undefined ? {} : { dropped: after + 1 }) } },
  );
  if (after !== undefined) onDropped?.(schedule, after + 1);
}

/** Whether something waits on the row for its build: a schedule that runs, or a fire to settle. */
const isLive = ({ isEnabled, erasedAt, reserved }: ScheduleRecord): boolean =>
  reserved !== undefined || (isEnabled && erasedAt === undefined);

/** The builds of the rows that stand above `own`, each once. */
function buildsAbove(
  rows: readonly ScheduleRecord[],
  own: ScheduleBuild,
): readonly ScheduleBuild[] {
  const above = new Map<string, ScheduleBuild>();
  for (const { build } of rows)
    if (build !== undefined && build.buildSequence > own.buildSequence)
      above.set(JSON.stringify([build.buildId, build.buildSequence]), build);
  return [...above.values()];
}

export class ScheduleSync {
  /** The build the rows were last declared for; the rank of an activated build changes and is declared again. */
  #declaredFor: string | undefined;
  #refused: ReadonlySet<string> = new Set();
  #refusedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly parts: ScheduleSyncParts) {}

  /** One look: declares what has to be declared, and nothing when the rows are as they should be. */
  async run(): Promise<void> {
    const { builds, store } = this.parts;
    const ref = builds.ref();
    if (ref === undefined) return;
    const own: ScheduleBuild = { buildId: ref.buildId, buildSequence: ref.buildSequence };
    const rows = await store.list(builds.application);
    if (!this.#isStale(rows, own)) return;
    const above = buildsAbove(rows, own);
    const isFirst = this.#declaredFor !== named(own);
    // a live newer build owns the rows: this one declares what is new to the store and leaves the rest
    const rolledBack = above.length > 0 && (await this.#isHighestAlive(own)) ? above : [];
    if (!isFirst && above.length > 0 && rolledBack.length === 0) return;
    await this.#declare(own, rolledBack);
  }

  /**
   * Whether a row is not as this build would have it: undeclared by it yet, missing, or another build's. A live row of
   * another build counts whether this one declares the schedule or not: only the row's build claims it, and that one may be gone.
   * One whose tenant was erased since is asked for again like one the store refused: the tenant may have been readmitted.
   */
  #isStale(rows: readonly ScheduleRecord[], own: ScheduleBuild): boolean {
    if (this.#declaredFor !== named(own)) return true;
    const isErased = rows.some(
      (row) =>
        row.erasedAt !== undefined &&
        isBuiltBy(row, own) &&
        this.parts.names.includes(row.schedule),
    );
    const isRetryDue =
      (this.#refused.size > 0 || isErased) &&
      this.parts.clock.now().getTime() - this.#refusedAt >= RETRY_REFUSED_EVERY;
    if (isRetryDue || rows.some((row) => isLive(row) && !isBuiltBy(row, own))) return true;
    const expected = this.parts.names.filter((name) => !this.#refused.has(name));
    const held = new Set(rows.filter((row) => isBuiltBy(row, own)).map(({ schedule }) => schedule));
    return expected.some((name) => !held.has(name));
  }

  async #isHighestAlive(own: ScheduleBuild): Promise<boolean> {
    const live = await this.parts.builds.liveBuilds();
    // a canary (#1665) declares nothing and fires nothing: a build with canaries alone owns no schedule
    return live.filter(hasPrimary).every(({ buildSequence }) => buildSequence <= own.buildSequence);
  }

  async #declare(own: ScheduleBuild, rolledBack: readonly ScheduleBuild[]): Promise<void> {
    const { builds, store, definitions, clock, log } = this.parts;
    const outcome = await store.declare(builds.application, await definitions(), own, {
      rolledBack,
    });
    for (const { schedule, from } of outcome.takenOver)
      log.warn(
        "schedule.build-rollback-takeover",
        `${schedule}: build ${named(from)} has no live worker left; build ${named(own)} runs the schedule again, as it declares it`,
      );
    for (const dropped of outcome.dropped) toldDropped(this.parts, dropped, own);
    for (const schedule of outcome.refused)
      if (!this.#refused.has(schedule))
        log.warn(
          "schedule.tenant-erased",
          `${schedule}: its tenant's data was erased — the schedule does not run until the tenant is readmitted`,
        );
    this.#declaredFor = named(own);
    this.#refused = new Set(outcome.refused);
    this.#refusedAt = clock.now().getTime();
  }
}
