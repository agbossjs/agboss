import type { ChildClaimEligibility, ChildClaimEntry } from "../../infrastructure/child-claim.js";
import { ResumeProblemCode } from "../../resume/resume-problems.js";
import { childEntriesOf, compatibleEntryKeys, entryKeyOf } from "../../resume/child-entries.js";
import { RANK_REFRESH_EVERY, type OwnBuild } from "../own-build.js";

/**
 * What this build may claim of the child queue (#1465, ADR-0043): the `(snapshotHash, entryKey)` pairs of every snapshot
 * the store holds at which this build's own snapshot can continue a queued child — computed here, in TypeScript, from the
 * relation (`child-entries.ts`), never in the store — and its rank now. The store's one atomic claim takes a child only
 * when its pair is among them and its rank is not above this build's, so an older build of a rolling deployment never
 * runs a child a newer one queued, and a build that cannot continue a child leaves it to one that can.
 *
 * Read from the store at most every `RANK_REFRESH_EVERY`, per snapshot once (a snapshot is immutable): a build that registers
 * between two reads is seen at the next, and a child it queued waits for that read at worst. A snapshot nobody can read
 * is no entry (the child waits); one of a newer format is counted and warned about once, and left to a newer build.
 */
export class ChildEligibility {
  #readAt = Number.NEGATIVE_INFINITY;
  #entries: readonly ChildClaimEntry[] = [];
  /** The entry keys of each snapshot this build may continue, by its hash: immutable once read. */
  readonly #compatible = new Map<string, readonly string[]>();
  readonly #newer = new Set<string>();

  constructor(private readonly own: OwnBuild) {}

  /** The claim's filter now. */
  async current(): Promise<ChildClaimEligibility> {
    const buildSequence = await this.own.refreshedRank();
    const now = this.own.clock.now().getTime();
    if (now - this.#readAt >= RANK_REFRESH_EVERY) {
      this.#entries = await this.#read();
      this.#readAt = now;
    }
    return { buildSequence, entries: this.#entries };
  }

  async #read(): Promise<readonly ChildClaimEntry[]> {
    const { own } = this;
    // a build that registered nothing has no rank: it may claim no child that names a build
    if (own.ref === undefined) return [];
    const builds = await own.records.listBuilds(own.application);
    const entries: ChildClaimEntry[] = [];
    for (const snapshotHash of new Set(builds.map((build) => build.snapshotHash)))
      for (const entryKey of await this.#keysOf(snapshotHash))
        entries.push({ snapshotHash, entryKey });
    return entries;
  }

  async #keysOf(snapshotHash: string): Promise<readonly string[]> {
    const { own } = this;
    const known = this.#compatible.get(snapshotHash);
    if (known !== undefined) return known;
    // the same snapshot: every launch of it is compatible with itself
    if (snapshotHash === own.ref?.snapshotHash) {
      const mine = childEntriesOf(own.snapshot).map(entryKeyOf);
      this.#compatible.set(snapshotHash, mine);
      return mine;
    }
    const old = await own.oldSnapshot(snapshotHash);
    if (old.kind === "newer-format") {
      this.#leftToNewer(snapshotHash, old.format);
      return [];
    }
    // missing (a damaged or swept row): not cached, read again at the next look
    if (old.kind === "missing") return [];
    const keys = compatibleEntryKeys(old.snapshot, own.snapshot);
    this.#compatible.set(snapshotHash, keys);
    return keys;
  }

  #leftToNewer(snapshotHash: string, format: number): void {
    if (this.#newer.has(snapshotHash)) return;
    this.#newer.add(snapshotHash);
    this.own.sources.onNewerFormat?.();
    this.own.log.warn(
      ResumeProblemCode.NewerSnapshotFormat,
      `queued children under snapshot ${snapshotHash} (format ${String(format)}) are left to a newer build: this build reads an older format`,
      {},
    );
  }
}

/** The filter of an instance's claims: none without a build of its own (a store written before the build store). */
export const eligibilityOf = (
  own: OwnBuild | undefined,
): (() => Promise<ChildClaimEligibility>) | undefined => {
  if (own === undefined) return undefined;
  const eligibility = new ChildEligibility(own);
  return () => eligibility.current();
};
