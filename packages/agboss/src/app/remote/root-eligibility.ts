import type { RootClaimEligibility, RootClaimEntry } from "../../infrastructure/root-claim.js";
import { rootEntryKeyOf } from "../../infrastructure/root-claim.js";
import { ResumeProblemCode } from "../../resume/resume-problems.js";
import { restingProblems } from "../../resume/resume-relation.js";
import type { ResumeSnapshot } from "../../resume/resume-snapshot.js";
import { RANK_REFRESH_EVERY, type OwnBuild } from "../own-build.js";
import { isFirstLeftToNewer } from "./newer-format-once.js";

/**
 * What this build may claim of the root queue (#1614, #1465 R11, ADR-0043): the `(snapshotHash, "${workflow}:${start}")`
 * pairs of every snapshot the store holds at whose start this build's own snapshot has no problem — computed here, in
 * TypeScript, from the same relation the child claim uses, never in the store — and its rank now. The store's one atomic
 * claim keeps to them: an older build of a rolling deployment never starts a root a newer one queued, and a build that cannot
 * start a root leaves it to one that can. Read at most every `RANK_REFRESH_EVERY`, each snapshot once (it is immutable).
 */
class RootEligibility {
  #read: { readonly at: number; readonly entries: readonly RootClaimEntry[] } | undefined;
  readonly #newer = new Set<string>();

  constructor(
    private readonly own: OwnBuild,
    private readonly claims: InstanceClaims,
  ) {}

  async current(): Promise<RootClaimEligibility> {
    const buildSequence = await this.own.refreshedRank();
    const now = this.own.clock.now().getTime();
    if (this.#read === undefined || now - this.#read.at >= RANK_REFRESH_EVERY)
      this.#read = { at: now, entries: await this.#entries() };
    return {
      selfBuildId: this.own.ref?.buildId,
      buildSequence,
      entries: this.#read.entries,
      ...claimsNow(this.claims),
    };
  }

  async #entries(): Promise<readonly RootClaimEntry[]> {
    const { own } = this;
    const mine = own.ref;
    // a build that registered nothing has no rank: it may claim no root that names a build
    if (mine === undefined) return [];
    const builds = await own.records.listBuilds(own.application);
    const entries: RootClaimEntry[] = [];
    for (const snapshotHash of new Set(builds.map((build) => build.snapshotHash)))
      for (const entryKey of await this.#keysOf(snapshotHash, mine.snapshotHash))
        entries.push({ snapshotHash, entryKey });
    return entries;
  }

  async #keysOf(snapshotHash: string, mine: string): Promise<readonly string[]> {
    if (snapshotHash === mine) return startKeysOf(this.own.snapshot);
    const old = await this.own.oldSnapshot(snapshotHash);
    if (old.kind === "newer-format") {
      this.#leftToNewer(snapshotHash, old.format);
      return [];
    }
    // missing: a damaged or swept row
    if (old.kind === "missing") return [];
    const { snapshot } = this.own;
    return startKeysOf(
      old.snapshot,
      (workflow, node) => restingProblems(old.snapshot, snapshot, { workflow, node }).length === 0,
    );
  }

  #leftToNewer(snapshotHash: string, format: number): void {
    if (this.#newer.has(snapshotHash)) return;
    this.#newer.add(snapshotHash);
    if (isFirstLeftToNewer(this.own, snapshotHash)) this.own.sources.onNewerFormat?.();
    this.own.log.warn(
      ResumeProblemCode.NewerSnapshotFormat,
      `queued roots under snapshot ${snapshotHash} (format ${String(format)}) are left to a newer build: this build reads an older format`,
      {},
    );
  }
}

/** The keys of the starts of `snapshot` that `mayStart` allows (all of them by default). */
function startKeysOf(
  snapshot: ResumeSnapshot,
  mayStart: (workflow: string, node: string) => boolean = () => true,
): readonly string[] {
  const keys: string[] = [];
  for (const [workflow, flow] of Object.entries(snapshot.workflows))
    for (const node of flow.starts)
      if (mayStart(workflow, node)) keys.push(rootEntryKeyOf(workflow, node));
  return keys;
}

/** What an instance's experiments make of its claims (#1665). */
export interface InstanceClaims {
  /** A canary takes only what is pinned to its build. */
  readonly isCanary?: boolean | undefined;
  /** The profiles it cannot build now. */
  readonly withoutProfiles?: (() => readonly string[]) | undefined;
}

function claimsNow(
  claims: InstanceClaims,
): Pick<RootClaimEligibility, "pinnedOnly" | "withoutProfiles"> {
  const withoutProfiles = claims.withoutProfiles?.() ?? [];
  return {
    ...(claims.isCanary === true ? { pinnedOnly: true } : {}),
    ...(withoutProfiles.length === 0 ? {} : { withoutProfiles }),
  };
}

/** What a canary with no build of its own claims: nothing is pinned to it. */
const NOTHING: RootClaimEligibility = { buildSequence: 0, entries: [], pinnedOnly: true };

/** The filter of an instance's root claims: none without a build of its own; a canary's (#1665) takes only what is pinned to its build. */
export const rootEligibilityOf = (
  own: OwnBuild | undefined,
  claims: InstanceClaims = {},
): (() => Promise<RootClaimEligibility>) | undefined => {
  if (own === undefined)
    return claims.isCanary === true ? () => Promise.resolve(NOTHING) : undefined;
  const eligibility = new RootEligibility(own, claims);
  return () => eligibility.current();
};
