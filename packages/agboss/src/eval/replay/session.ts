import {
  invalidationsOf,
  manifestDigestOf,
  type Invalidation,
  type ReplayManifest,
} from "./manifest.js";
import {
  entryOf,
  lookupOf,
  replayFileOf,
  type ReplayEntry,
  type ReplayKeyParts,
  type ReplayKind,
  type ReplayLookup,
  type ReplayMiss,
} from "./entry.js";
import { lastManifestOf, replayLastFileOf, type ReplayLast } from "./last.js";

/**
 * A run's replay session (#863): what `--replay-unchanged` hands the run — a store, the clock, the ttl and
 * the identity of what a recorded value rests on — and what the session writes back for the report: one
 * decision per value asked for, replayed or live, with the exact reason when live. The files are the caller's
 * (`ReplayStore`); the manifests are the caller's too, because only the CLI reads a project's sources.
 */

/** Where entries are read from and written to: flat files, by name. */
export interface ReplayStore {
  /** The parsed file; `undefined` when it is not there or is not JSON — never a throw. */
  read(file: string): unknown;
  /** Writes the entry whole or not at all (a temporary file, then a rename): an interrupted run leaves no half entry. */
  write(file: string, entry: ReplayEntry | ReplayLast): void;
}

/** What the session decided of one value. */
export interface ReplayDecision {
  readonly kind: ReplayKind;
  readonly suite: string;
  readonly caseName: string;
  readonly run: number;
  /** The judge, for a verdict. */
  readonly judge?: string;
  readonly outcome: "replayed" | "live";
  /** Live: why. */
  readonly reason?: ReplayMiss["reason"] | "write-failed" | "not-recorded";
  /** Live, because a dependency differs: which. */
  readonly invalidations?: readonly Invalidation[];
  /** Replayed: what the live run had cost, which this one did not spend. */
  readonly savedUsd?: number;
  readonly savedTokens?: number;
}

/** What `--replay-unchanged` gives a run. */
export interface EvalReplay {
  /** How old an entry may be; `0` or less asks for no replay at all. */
  readonly ttlMs: number;
  readonly now: () => Date;
  readonly store: ReplayStore;
  /** The profile the application was built on, in every key. */
  readonly profile?: string | undefined;
  /** The digest of the chaos the run was built with; none without. */
  readonly chaos?: string | undefined;
  /** The clock epoch of the run (a pinned business instant); none when the run reads the real one. */
  readonly clockEpoch?: string | undefined;
  /**
   * The identity of a case as written — its surface (#1466): its values and its `given`, its expectations, its tools and
   * judges, a sandbox stub by its source — as the caller resolved it; `undefined`: the case's identity cannot be
   * established and its runs are live.
   */
  readonly caseIdentityOf: (suite: string, caseName: string) => string | undefined;
  /** The identity of the suite's node (a suite of one node), as the caller resolved it; `undefined`: it cannot be established, the run is live. */
  readonly manifestOfNode: (suite: string) => ReplayManifest | undefined;
  /** The identity of a model judge in a suite (the suite's model provider is part of it), as the caller resolved it; `undefined`: live. */
  readonly manifestOfJudge: (suite: string, judge: string) => ReplayManifest | undefined;
  /** What was decided, in order: the session appends, the report reads. */
  readonly decisions: ReplayDecision[];
}

/** What is asked of the session for one value. */
export interface ReplayAsk<T> {
  readonly keyParts: Omit<ReplayKeyParts, "manifest" | "profile" | "chaos" | "clockEpoch">;
  readonly manifest: ReplayManifest | undefined;
  readonly decision: Pick<ReplayDecision, "kind" | "suite" | "caseName" | "run" | "judge">;
  /** The stored payload as a `T`; `undefined` for one that is not. */
  readonly payloadOf: (payload: unknown) => T | undefined;
  /** What the live value costs, for the report of what a replay saved. */
  readonly costOf: (value: T) => { readonly usd: number; readonly tokens: number };
  /** Whether the live value is one worth keeping: a failure of the infrastructure is never recorded. */
  readonly isRecordable: (value: T) => boolean;
}

type Decided = Omit<ReplayDecision, "kind" | "suite" | "caseName" | "run" | "judge">;

/** What the cache says of one value asked for now. */
interface Looked<T> {
  readonly keyParts: ReplayKeyParts;
  readonly file: string;
  readonly manifest: ReplayManifest;
  readonly found: ReplayLookup<T>;
}

/** The ask's key and the lookup of it, for a session that reads; `undefined` when it cannot (no ttl, no manifest). */
function lookedUp<T>(replay: EvalReplay, ask: ReplayAsk<T>): Looked<T> | Decided {
  const { manifest } = ask;
  if (!(replay.ttlMs > 0)) return { outcome: "live", reason: "disabled" };
  if (manifest === undefined) return { outcome: "live", reason: "unpinned" };
  const keyParts: ReplayKeyParts = {
    ...ask.keyParts,
    profile: replay.profile ?? null,
    clockEpoch: replay.clockEpoch ?? null,
    chaos: replay.chaos ?? null,
    manifest: manifestDigestOf(manifest),
  };
  const file = replayFileOf(keyParts);
  const found = lookupOf(
    replay.store.read(file),
    file,
    { keyParts, manifest },
    { now: replay.now(), ttlMs: replay.ttlMs },
    ask.payloadOf,
  );
  return { keyParts, file, manifest, found };
}

const isLooked = <T>(value: Looked<T> | Decided): value is Looked<T> => "keyParts" in value;

/** Why a miss is a miss: the dependency that changed since the last recording when there is one, else the miss's own reason. */
function missOf<T>(replay: EvalReplay, looked: Looked<T>): Decided {
  const { keyParts, manifest, found } = looked;
  if (found.kind === "hit") throw new Error("a hit is no miss");
  const last = lastManifestOf(
    replay.store.read(replayLastFileOf(keyParts.kind, keyParts.suite, keyParts.judge)),
    keyParts.kind,
  );
  const changed = found.reason === "absent" ? invalidationsOf(last, manifest) : [];
  const invalidations = "invalidations" in found ? found.invalidations : changed;
  return {
    outcome: "live",
    reason: changed.length > 0 ? "manifest" : found.reason,
    ...(invalidations.length === 0 ? {} : { invalidations }),
  };
}

/**
 * What a run would do with the value, without running it or writing anything (`eval plan --replay-unchanged`): replayed
 * from a fresh entry, or live and why.
 */
export function previewOf<T>(replay: EvalReplay, ask: ReplayAsk<T>): Decided {
  const looked = lookedUp(replay, ask);
  if (!isLooked(looked)) return looked;
  if (looked.found.kind === "hit") {
    const saved = ask.costOf(looked.found.payload);
    return { outcome: "replayed", savedUsd: saved.usd, savedTokens: saved.tokens };
  }
  return missOf(replay, looked);
}

/**
 * The value, replayed from a fresh entry that rests on the same manifest, else live — recorded after, when it is
 * worth it. A session with a ttl of `0` neither reads nor writes. A manifest the caller could not establish is live
 * and says so; nothing is replayed in silence.
 */
export async function replayedOrLive<T>(
  replay: EvalReplay,
  ask: ReplayAsk<T>,
  live: () => Promise<T>,
): Promise<{ readonly value: T; readonly isReplayed: boolean; readonly recordedAt?: string }> {
  const decide = (more: Decided): void => {
    replay.decisions.push({ ...ask.decision, ...more });
  };
  const looked = lookedUp(replay, ask);
  if (!isLooked(looked)) {
    decide(looked);
    return { value: await live(), isReplayed: false };
  }
  const { found, keyParts, file, manifest } = looked;
  if (found.kind === "hit") {
    const saved = ask.costOf(found.payload);
    decide({ outcome: "replayed", savedUsd: saved.usd, savedTokens: saved.tokens });
    return { value: found.payload, isReplayed: true, recordedAt: found.recordedAt };
  }
  const why = missOf(replay, looked);
  const value = await live();
  // a manifest with an unpinned dependency was never replayable: nothing is recorded, and the reason stays "unpinned"
  if (found.reason === "unpinned") {
    decide(why);
    return { value, isReplayed: false };
  }
  if (!ask.isRecordable(value)) {
    decide({ ...why, reason: "not-recorded" });
    return { value, isReplayed: false };
  }
  const entry = entryOf(keyParts, manifest, value, replay.now());
  try {
    if (entry === undefined) throw new Error("not replayable");
    replay.store.write(file, entry);
    replay.store.write(replayLastFileOf(keyParts.kind, keyParts.suite, keyParts.judge), {
      schema: entry.schema,
      kind: entry.kind,
      manifest,
      recordedAt: entry.recordedAt,
    });
    decide(why);
  } catch {
    decide({ ...why, reason: "write-failed" });
  }
  return { value, isReplayed: false };
}
