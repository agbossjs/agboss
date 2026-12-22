import type { ChildClaimEligibility, ChildClaimEntry } from "../../infrastructure/child-claim.js";
import { ResumeProblemCode } from "../../resume/resume-problems.js";
import { childEntriesOf, compatibleEntryKeys, entryKeyOf } from "../../resume/child-entries.js";
import { RANK_REFRESH_EVERY, type OwnBuild } from "../own-build.js";
import { isFirstLeftToNewer } from "./newer-format-once.js";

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
  /** When the entries were read and what they were: none before the first look. */
  #read: { readonly at: number; readonly entries: readonly ChildClaimEntry[] } | undefined;
  /** The entry keys of each older snapshot this build may continue, by its hash: immutable once read. */
  readonly #compatible = new Map<string, readonly string[]>();
  readonly #newer = new Set<string>();
  /** The launches of the snapshot this build runs: every one is compatible with itself. */
  readonly #mine: readonly string[];

  constructor(private readonly own: OwnBuild) {
    this.#mine = childEntriesOf(own.snapshot).map(entryKeyOf);
  }

  /** The claim's filter now. */
  async current(): Promise<ChildClaimEligibility> {
    const buildSequence = await this.own.refreshedRank();
    const now = this.own.clock.now().getTime();
    if (this.#read === undefined || now - this.#read.at >= RANK_REFRESH_EVERY)
      this.#read = { at: now, entries: await this.#entries() };
    return { buildSequence, entries: this.#read.entries };
  }

  async #entries(): Promise<readonly ChildClaimEntry[]> {
    const { own } = this;
    const mine = own.ref;
    // a build that registered nothing has no rank: it may claim no child that names a build
    if (mine === undefined) return [];
    const builds = await own.records.listBuilds(own.application);
    const entries: ChildClaimEntry[] = [];
    for (const snapshotHash of new Set(builds.map((build) => build.snapshotHash)))
      for (const entryKey of await this.#keysOf(snapshotHash, mine.snapshotHash))
        entries.push({ snapshotHash, entryKey });
    return entries;
  }

  async #keysOf(snapshotHash: string, mine: string): Promise<readonly string[]> {
    if (snapshotHash === mine) return this.#mine;
    return this.#compatible.get(snapshotHash) ?? (await this.#proven(snapshotHash));
  }

  /** The entry keys of an older snapshot this build proves compatible; none for one it cannot read (not remembered: read again at the next look). */
  async #proven(snapshotHash: string): Promise<readonly string[]> {
    const old = await this.own.oldSnapshot(snapshotHash);
    if (old.kind === "newer-format") {
      this.#leftToNewer(snapshotHash, old.format);
      return [];
    }
    // missing: a damaged or swept row
    if (old.kind === "missing") return [];
    const keys = compatibleEntryKeys(old.snapshot, this.own.snapshot);
    // Stryker disable next-line CallExpression: equivalent: a cache of a pure result, only the relation's cost is saved (the snapshot itself is read once by `oldSnapshot`)
    this.#compatible.set(snapshotHash, keys);
    return keys;
  }

  #leftToNewer(snapshotHash: string, format: number): void {
    if (this.#newer.has(snapshotHash)) return;
    this.#newer.add(snapshotHash);
    if (isFirstLeftToNewer(this.own, snapshotHash)) this.own.sources.onNewerFormat?.();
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
