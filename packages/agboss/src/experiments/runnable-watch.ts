import { minutes } from "../units/index.js";
import { guardrailsOf } from "./defaults.js";
import { idOf, type VariantId } from "./monitor-report.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "./record.js";

export interface RunnableDeps {
  readonly now: () => Date;
  /** Whether a worker of the build beat its liveness row lately. */
  readonly hasLiveWorker: (buildId: string, variant: VariantId) => Promise<boolean>;
  /** Whether roots wait for the variant's profile and every worker alive said it cannot run it. */
  readonly isUnavailable?:
    ((experimentId: string, variant: ExperimentVariantRecord) => Promise<boolean>) | undefined;
}

/** How long a sight holds without another look, at one every 30 s: after it, nobody knows what was between the two. */
const SIGHT_GAP = minutes(3);

/** Whether somebody can run the variants (#1665 AC4), as the instance that judges them sees it look after look. */
export class RunnableWatch {
  /** Since when each variant was seen without anybody, look after look: this instance's own sight, forgotten when somebody is there. */
  readonly #gone = new Map<string, { readonly first: number; readonly last: number }>();

  constructor(private readonly deps: RunnableDeps) {}

  /** Why nobody has been able to run the variant for `targetBuildOfflineGrace`; `undefined` when somebody may. */
  async reasonAgainst(
    record: ExperimentRecord,
    variant: ExperimentVariantRecord,
  ): Promise<string | undefined> {
    const { experimentId } = record;
    const { buildId, profile, variantId } = variant;
    const grace = guardrailsOf(record.guardrails ?? {}).targetBuildOfflineGrace;
    const isOffline =
      buildId !== undefined && !(await this.deps.hasLiveWorker(buildId, idOf(record, variant)));
    if (this.#goneFor(["build", experimentId, variantId], isOffline) >= grace)
      return "offline_build";
    const isUnavailable =
      profile !== undefined && (await this.deps.isUnavailable?.(experimentId, variant)) === true;
    return this.#goneFor(["profile", experimentId, variantId], isUnavailable) >= grace
      ? "profile-unavailable"
      : undefined;
  }

  /** How long `isGone` was so at every look; below 0 when it is not. */
  #goneFor(what: readonly string[], isGone: boolean): number {
    const key = JSON.stringify(what);
    if (!isGone) {
      this.#gone.delete(key);
      return -1;
    }
    const now = this.deps.now().getTime();
    const seen = this.#gone.get(key);
    const first = seen !== undefined && now - seen.last <= SIGHT_GAP ? seen.first : now;
    this.#gone.set(key, { first, last: now });
    return now - first;
  }
}
