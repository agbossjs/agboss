import type { ChildClaimEligibility, ChildClaimEntry } from "../../infrastructure/child-claim.js";
import { ResumeProblemCode } from "../../resume/resume-problems.js";
import {
  childEntriesOf,
  compatibleEntryKeys,
  entryKeyOf,
  ownSnapshotKeyOf,
} from "../../resume/child-entries.js";
import { RANK_REFRESH_EVERY, type OwnBuild } from "../own-build.js";
import { pinSuffixOf } from "../tree-assignment.js";
import type { InstanceClaims } from "./root-eligibility.js";
import { isFirstLeftToNewer } from "./newer-format-once.js";

/** What an instance's experiments make of its child claims (#1665). */
export interface ChildClaims extends InstanceClaims {
  /** The profiles a tree may be pinned to: those of the open experiments, read as often as the builds. */
  readonly profiles?: (() => Promise<readonly string[]>) | undefined;
  /** The profiles this instance has a set of now: a tree that runs here has its children claimed at once. */
  readonly builtProfiles?: (() => readonly string[]) | undefined;
}

interface ReadEntries {
  readonly at: number;
  readonly entries: readonly ChildClaimEntry[];
  readonly profiles: readonly string[];
}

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
  #read: ReadEntries | undefined;
  /** The entry keys of each older snapshot this build may continue, by its hash: immutable once read. */
  readonly #compatible = new Map<string, readonly string[]>();
  readonly #newer = new Set<string>();
  /** The launches of the snapshot this build runs: every one is compatible with itself, a child kept for this snapshot too (#1614). */
  readonly #mine: readonly string[];

  constructor(
    private readonly own: OwnBuild,
    private readonly claims: ChildClaims,
  ) {
    this.#mine = childEntriesOf(own.snapshot).flatMap((entry) => {
      const key = entryKeyOf(entry);
      return [key, ownSnapshotKeyOf(key)];
    });
  }

  /** The claim's filter now. */
  async current(): Promise<ChildClaimEligibility> {
    const buildSequence = await this.own.refreshedRank();
    const now = this.own.clock.now().getTime();
    if (this.#read === undefined || now - this.#read.at >= RANK_REFRESH_EVERY)
      this.#read = {
        at: now,
        entries: await this.#entries(),
        profiles: (await this.claims.profiles?.()) ?? [],
      };
    return { buildSequence, entries: this.#pinned(this.#read) };
  }

  /** The entries with the pins (#1665) this instance may run: its own build's, and the profiles it can build now. */
  #pinned({ entries, profiles }: ReadEntries): readonly ChildClaimEntry[] {
    // Stryker disable next-line ArrayDeclaration: equivalent: without is only passed to includes() against real profile names
    const without = this.claims.withoutProfiles?.() ?? [];
    const known = new Set([...profiles, ...(this.claims.builtProfiles?.() ?? [])]);
    const targets = [undefined, ...[...known].filter((profile) => !without.includes(profile))];
    const pinnedTo = (from: readonly ChildClaimEntry[], targetBuildId?: string) =>
      targets.flatMap((targetProfile) => {
        const pin = pinSuffixOf({ targetBuildId, targetProfile });
        return from.map((entry) => ({ ...entry, entryKey: entry.entryKey + pin }));
      });
    const mine = this.own.ref;
    // a child pinned to this build was queued by it, under its own snapshot
    // Stryker disable next-line OptionalChaining: equivalent: #pinned is only called from #read when mine !== undefined
    const queuedHere = entries.filter((entry) => entry.snapshotHash === mine?.snapshotHash);
    const ownPins = pinnedTo(queuedHere, mine?.buildId);
    return this.claims.isCanary === true ? ownPins : [...pinnedTo(entries), ...ownPins];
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
  claims: ChildClaims = {},
): (() => Promise<ChildClaimEligibility>) | undefined => {
  if (own === undefined) return undefined;
  const eligibility = new ChildEligibility(own, claims);
  return () => eligibility.current();
};
