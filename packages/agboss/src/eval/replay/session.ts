import {
  invalidationsOf,
  manifestDigestOf,
  type Invalidation,
  type ReplayManifest,
} from "./manifest.js";
import {
  lookupOf,
  replayFileOf,
  type ReplayEntry,
  type ReplayKeyParts,
  type ReplayKind,
  type ReplayLookup,
  type ReplayMiss,
} from "./entry.js";
import { lastManifestOf, replayLastFileOf, type ReplayLast } from "./last.js";
import { liveOrTold, recordFailure } from "./record.js";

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
  /** A workflow step: its node's name. */
  readonly node?: string;
  /** A workflow step: its visit of the node, from 1. */
  readonly visit?: number;
  /** A workflow step: its copy, from 1. */
  readonly copy?: number;
  /** A workflow step in a per-item run: the item's index, from 0. */
  readonly item?: number;
  readonly outcome: "replayed" | "live";
  /** Live: why. */
  readonly reason?: ReplayMiss["reason"] | "write-failed" | "not-recorded";
  /** Live, because a dependency differs: which. */
  readonly invalidations?: readonly Invalidation[];
  /** Replayed: what the live run had cost, which this one did not spend. */
  readonly savedUsd?: number;
  readonly savedTokens?: number;
  /** Replayed step: how long the live step took; telemetry only. */
  readonly savedLatencyMs?: number;
  /** Replayed step: how many replies of its agent its judges turned down; telemetry only. */
  readonly savedRetries?: number;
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
  /**
   * The identity of a workflow step's node (an `@Agent` or a model `@Router`) in a suite of a workflow, by the node's
   * name, as the caller resolved it; `undefined`: it cannot be established, the step is live.
   */
  readonly manifestOfStep: (suite: string, node: string) => ReplayManifest | undefined;
  /** The identity of a model judge in a suite (the suite's model provider is part of it), as the caller resolved it; `undefined`: live. */
  readonly manifestOfJudge: (suite: string, judge: string) => ReplayManifest | undefined;
  /** What was decided, in order: the session appends, the report reads. */
  readonly decisions: ReplayDecision[];
}

/** What a live value cost: what a replay of it saves. */
export interface ReplaySaved {
  readonly usd: number;
  readonly tokens: number;
  /** A step's: how long it took. */
  readonly latencyMs?: number;
  /** A step's: the replies of its agent its judges turned down. */
  readonly retries?: number;
}

/** The attempt a value is asked for, as its replay knows it (#884): what it was refused, and what it was answered. */
export interface ReplayingAttempt {
  /** The first call the attempt was refused; none while there was none. */
  readonly refusal: () => unknown;
  /**
   * How many calls the suite's cassette or the case's `given` has answered so far. The answers are queues: a replayed
   * step would leave its own there for a later live step, so a step that took one is never recorded.
   */
  readonly answered: () => number;
}

/** What is asked of the session for one value. */
export interface ReplayAsk<T> {
  /** What the value is keyed by besides the session's and the manifest; `undefined`: it cannot be keyed, it is live. */
  readonly keyParts:
    Omit<ReplayKeyParts, "manifest" | "profile" | "chaos" | "clockEpoch"> | undefined;
  readonly manifest: ReplayManifest | undefined;
  readonly decision: Pick<
    ReplayDecision,
    "kind" | "suite" | "caseName" | "run" | "judge" | "node" | "visit" | "copy" | "item"
  >;
  /** The stored payload as a `T`; `undefined` for one that is not. */
  readonly payloadOf: (payload: unknown) => T | undefined;
  /** What the live value costs, for the report of what a replay saved. */
  readonly costOf: (value: T) => ReplaySaved;
  /** Whether the live value is one worth keeping: a failure of the infrastructure is never recorded. */
  readonly isRecordable: (value: T) => boolean;
  /** The attempt that asks; one that was refused a call records nothing: the next run would replay past the refusal. */
  readonly attempt?: ReplayingAttempt | undefined;
  /** What is written for a live value, when it is not the value itself (a step keeps its outcome without its spend). */
  readonly recordOf?: (value: T) => unknown;
}

type Decided = Omit<
  ReplayDecision,
  "kind" | "suite" | "caseName" | "run" | "judge" | "node" | "visit" | "copy" | "item"
>;

/** What a replay saved, as the decision keeps it. */
const savedOf = (saved: ReplaySaved): Decided => ({
  outcome: "replayed",
  savedUsd: saved.usd,
  savedTokens: saved.tokens,
  ...(saved.latencyMs === undefined ? {} : { savedLatencyMs: saved.latencyMs }),
  ...(saved.retries === undefined ? {} : { savedRetries: saved.retries }),
});

/** What `replayedOrLive` gives: the value, and when it was recorded when it is a replay. */
export type Replayed<T> =
  | { readonly value: T; readonly isReplayed: true; readonly recordedAt: string }
  | { readonly value: T; readonly isReplayed: false };

/** Where a value is kept: its key, its file and the manifest it rests on. */
export interface Asked {
  readonly keyParts: ReplayKeyParts;
  readonly file: string;
  readonly manifest: ReplayManifest;
}

type Miss = Extract<ReplayLookup<never>, { readonly kind: "miss" }>;

/** The ask's key and the lookup of it, for a session that reads; a decision when it cannot (no ttl, no key, no manifest). */
function lookedUp<T>(
  replay: EvalReplay,
  ask: ReplayAsk<T>,
): { readonly asked: Asked; readonly found: ReplayLookup<T> } | Decided {
  const { manifest } = ask;
  if (!(replay.ttlMs > 0)) return { outcome: "live", reason: "disabled" };
  if (manifest === undefined || ask.keyParts === undefined)
    return { outcome: "live", reason: "unpinned" };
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
  return { asked: { keyParts, file, manifest }, found };
}

const isDecision = (value: object): value is Decided => "outcome" in value;

/** Why a miss is a miss: the dependency that changed since the last recording when there is one, else the miss's own reason. */
function missOf(replay: EvalReplay, asked: Asked, found: Miss): Decided {
  const { keyParts, manifest } = asked;
  const last = lastManifestOf(
    replay.store.read(
      replayLastFileOf(keyParts.kind, keyParts.suite, keyParts.judge ?? keyParts.node),
    ),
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
  if (isDecision(looked)) return looked;
  const { found, asked } = looked;
  if (found.kind === "miss") return missOf(replay, asked, found);
  return savedOf(ask.costOf(found.payload));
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
): Promise<Replayed<T>> {
  const decide = (more: Decided): void => {
    replay.decisions.push({ ...ask.decision, ...more });
  };
  const looked = lookedUp(replay, ask);
  if (isDecision(looked)) {
    decide(looked);
    return { value: await live(), isReplayed: false };
  }
  const { found, asked } = looked;
  if (found.kind === "hit") {
    decide(savedOf(ask.costOf(found.payload)));
    return { value: found.payload, isReplayed: true, recordedAt: found.recordedAt };
  }
  const why = missOf(replay, asked, found);
  // a step that paused or failed is no recorded value, and its decision is still told
  const value = await liveOrTold(live, () => {
    decide({ ...why, reason: "not-recorded" });
  });
  // a manifest with an unpinned dependency was never replayable: nothing is recorded, and the reason stays "unpinned"
  if (found.reason === "unpinned") {
    decide(why);
    return { value, isReplayed: false };
  }
  if (ask.attempt?.refusal() !== undefined || !ask.isRecordable(value)) {
    decide({ ...why, reason: "not-recorded" });
    return { value, isReplayed: false };
  }
  const failed = recordFailure(replay, ask, asked, value);
  decide(failed === undefined ? why : { ...why, reason: failed });
  return { value, isReplayed: false };
}
