import { z } from "zod";
import { canonicalDigest } from "../../trust/canonical.js";
import {
  invalidationsOf,
  isReplayable,
  manifestDigestOf,
  type Invalidation,
  type ReplayManifest,
} from "./manifest.js";

/**
 * One entry of the replay cache (#863, decisions 34 and 40): what a step or a judge gave, with everything that
 * decides whether it may stand for a run now. It is a derived artifact of one machine's runs, never trusted by
 * its file: an entry is a hit only when its own key, its key's parts, its payload's digest, its manifest and its age
 * all agree with what is asked now — anything else is a miss that says why, never an error and never a guess.
 *
 * The key carries `(runIndex, variantIndex, visitNumber, copyNumber, itemIndex, quorumGroup, profile, clockEpoch,
 * chaos)`: one stochastic output is never reused across the runs `1..k`, nor across loop visits, parallel copies,
 * items, quorum groups, profiles, clock epochs or chaos settings. Pure: the files are the caller's.
 */

/** The shape version of an entry; an entry of another one is a miss. */
export const REPLAY_ENTRY_SCHEMA = 1;

/** What an entry holds: a whole run of a node case, one step of a workflow (its node's outcome), or one judge's verdict. */
export type ReplayKind = "run" | "step" | "judge";

/** Everything the identity of a recorded value is made of besides its manifest. */
export interface ReplayKeyParts {
  readonly kind: ReplayKind;
  readonly suite: string;
  readonly caseName: string;
  /** The case as written — its surface (#1466): another case body, `given` or expectation is another key. */
  readonly caseIdentity: string;
  /** The judge's name (`judge` entries). */
  readonly judge: string | null;
  /** The digest of what the judge was shown (`judge` entries). */
  readonly artifacts: string | null;
  /** The node of a workflow step, by its component's name (`step` entries). */
  readonly node: string | null;
  /**
   * The digest of everything the step read (`step` entries): its input slots, the earlier versions of a `historyOf`
   * field, the history and memory it sees, the transcriptions of its files, the PII tokens, the tenant and execution
   * contexts, and the item and copy it runs for. A changed output upstream changes it: the steps below miss.
   */
  readonly stepInputDigest: string | null;
  /** `1..k`. */
  readonly runIndex: number;
  readonly variantIndex: number | null;
  readonly visitNumber: number | null;
  readonly copyNumber: number | null;
  readonly itemIndex: number | null;
  readonly quorumGroup: string | null;
  readonly profile: string | null;
  readonly clockEpoch: string | null;
  /** The digest of the chaos the run was built with; none without chaos. */
  readonly chaos: string | null;
  /** `manifestDigestOf(manifest)`. */
  readonly manifest: string;
}

/** The part names of a key; every one is in the digest, so none can be left out by a caller. */
const KEY_FIELDS: readonly (keyof ReplayKeyParts)[] = [
  "kind",
  "suite",
  "caseName",
  "caseIdentity",
  "judge",
  "artifacts",
  "node",
  "stepInputDigest",
  "runIndex",
  "variantIndex",
  "visitNumber",
  "copyNumber",
  "itemIndex",
  "quorumGroup",
  "profile",
  "clockEpoch",
  "chaos",
  "manifest",
];

const keyDataOf = (parts: ReplayKeyParts): Record<string, unknown> =>
  Object.fromEntries(KEY_FIELDS.map((field) => [field, parts[field]]));

/** The file name of an entry, flat in the cache folder: its kind and the first 32 hex digits of its key's digest. */
export const replayFileOf = (parts: ReplayKeyParts): string =>
  `replay-${parts.kind}-${canonicalDigest(keyDataOf(parts)).slice(0, 32)}.json`;

/** An entry as written. */
export interface ReplayEntry {
  readonly schema: typeof REPLAY_ENTRY_SCHEMA;
  readonly kind: ReplayKind;
  /** The file's name: an entry moved to another name is a miss. */
  readonly file: string;
  readonly keyParts: ReplayKeyParts;
  readonly manifest: ReplayManifest;
  /** ISO 8601 instant it was recorded. */
  readonly recordedAt: string;
  readonly payload: unknown;
  /** `canonicalDigest(payload)`: a payload edited in place is a miss. */
  readonly payloadDigest: string;
}

/**
 * The entry to write. It is kept whatever the manifest: an entry of an unpinned manifest, or under a key of another one, is
 * never found again — a lookup refuses the one and no key names the other.
 */
export function entryOf(
  keyParts: ReplayKeyParts,
  manifest: ReplayManifest,
  payload: unknown,
  now: Date,
): ReplayEntry {
  // the payload as the file will read it: what JSON drops (an `undefined`) is no part of its digest
  const stored: unknown = JSON.parse(JSON.stringify(payload));
  return {
    schema: REPLAY_ENTRY_SCHEMA,
    kind: keyParts.kind,
    file: replayFileOf(keyParts),
    keyParts,
    manifest,
    recordedAt: now.toISOString(),
    payload: stored,
    payloadDigest: canonicalDigest(stored),
  };
}

/** Why a lookup is a miss. */
export type ReplayMiss =
  | { readonly reason: "disabled" }
  | { readonly reason: "unpinned"; readonly invalidations: readonly Invalidation[] }
  | { readonly reason: "absent" }
  | { readonly reason: "malformed" | "wrong-schema" | "wrong-key" | "tampered" | "bad-payload" }
  /** The key is made of the manifest's digest: a changed dependency is a key never recorded; the session names it from the last recording. */
  | { readonly reason: "manifest"; readonly invalidations: readonly Invalidation[] }
  | { readonly reason: "expired" | "from-the-future" };

/** A lookup's answer. */
export type ReplayLookup<T> =
  | { readonly kind: "hit"; readonly payload: T; readonly recordedAt: string }
  | ({ readonly kind: "miss" } & ReplayMiss);

const Digest = z.string().regex(/^[0-9a-f]{64}$/u);
const Nullable = <T extends z.ZodType>(type: T) => type.nullable();

const KeyPartsSchema = z.strictObject({
  kind: z.enum(["run", "step", "judge"]),
  suite: z.string(),
  caseName: z.string(),
  caseIdentity: z.string(),
  judge: Nullable(z.string()),
  artifacts: Nullable(z.string()),
  node: Nullable(z.string()),
  stepInputDigest: Nullable(Digest),
  runIndex: z.number().int().positive(),
  variantIndex: Nullable(z.number().int().nonnegative()),
  visitNumber: Nullable(z.number().int().positive()),
  copyNumber: Nullable(z.number().int().nonnegative()),
  itemIndex: Nullable(z.number().int().nonnegative()),
  quorumGroup: Nullable(z.string()),
  profile: Nullable(z.string()),
  clockEpoch: Nullable(z.string()),
  chaos: Nullable(z.string()),
  manifest: Digest,
});

export const ManifestSchema = z.strictObject({
  version: z.literal(1),
  parts: z.record(z.string(), Digest),
  unpinned: z.record(z.string(), z.string()),
});

const EntrySchema = z.strictObject({
  schema: z.number(),
  kind: z.enum(["run", "step", "judge"]),
  file: z.string(),
  keyParts: KeyPartsSchema,
  manifest: ManifestSchema,
  recordedAt: z.string(),
  payload: z.unknown(),
  payloadDigest: Digest,
});

/** What a lookup asks. */
export interface ReplayWant {
  readonly keyParts: ReplayKeyParts;
  readonly manifest: ReplayManifest;
}

interface Limits {
  readonly now: Date;
  readonly ttlMs: number;
}

/** What the ask alone rules out, before any file is looked at. */
function askMiss(want: ReplayWant, limits: Limits): ReplayMiss | undefined {
  if (!(limits.ttlMs > 0)) return { reason: "disabled" };
  return isReplayable(want.manifest)
    ? undefined
    : { reason: "unpinned", invalidations: invalidationsOf(undefined, want.manifest) };
}

type Stored = z.infer<typeof EntrySchema>;

/** Whether an entry read from `file` is the one asked for: its schema, its own file name, its key and its payload's digest. */
function entryMiss(entry: Stored, file: string, want: ReplayWant): ReplayMiss | undefined {
  if (entry.schema !== REPLAY_ENTRY_SCHEMA) return { reason: "wrong-schema" };
  const sameKey =
    entry.file === file &&
    entry.kind === want.keyParts.kind &&
    canonicalDigest(keyDataOf(entry.keyParts)) === canonicalDigest(keyDataOf(want.keyParts)) &&
    entry.keyParts.manifest === manifestDigestOf(entry.manifest);
  if (!sameKey) return { reason: "wrong-key" };
  return canonicalDigest(entry.payload) === entry.payloadDigest
    ? undefined
    : { reason: "tampered" };
}

/** Whether an entry is neither of a time that is no time, nor from the future, nor older than the ttl. */
function ageMiss(entry: Stored, limits: Limits): ReplayMiss | undefined {
  const age = limits.now.getTime() - Date.parse(entry.recordedAt);
  if (!Number.isFinite(age)) return { reason: "malformed" };
  if (age < 0) return { reason: "from-the-future" };
  return age > limits.ttlMs ? { reason: "expired" } : undefined;
}

/**
 * The payload a stored value still stands for, or why not. Every check fails closed and a miss never throws:
 * the ask (a ttl of `0`, a key of another manifest, an unpinned dependency), the shape and schema of the entry, the file it
 * was read from, its key parts against the ones asked, its payload's digest (the manifest is in the key), its age against
 * `ttlMs`, and the payload's own shape.
 */
export function lookupOf<T>(
  raw: unknown,
  file: string,
  want: ReplayWant,
  limits: Limits,
  payloadOf: (payload: unknown) => T | undefined,
): ReplayLookup<T> {
  const asked = askMiss(want, limits);
  if (asked !== undefined) return { kind: "miss", ...asked };
  if (raw === undefined) return { kind: "miss", reason: "absent" };
  const read = EntrySchema.safeParse(raw);
  if (!read.success) return { kind: "miss", reason: "malformed" };
  const bad = entryMiss(read.data, file, want) ?? ageMiss(read.data, limits);
  if (bad !== undefined) return { kind: "miss", ...bad };
  const payload = payloadOf(read.data.payload);
  return payload === undefined
    ? { kind: "miss", reason: "bad-payload" }
    : { kind: "hit", payload, recordedAt: read.data.recordedAt };
}
