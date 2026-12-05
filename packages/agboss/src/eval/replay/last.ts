import { z } from "zod";
import { canonicalDigest } from "../../trust/canonical.js";
import { ManifestSchema, REPLAY_ENTRY_SCHEMA, type ReplayKind } from "./entry.js";
import { isPortablePartName, replayManifestOf, type ReplayManifest } from "./manifest.js";

/**
 * The last manifest recorded for a suite's runs, or a judge's verdicts: a key rests on the manifest's digest, so a
 * changed dependency is a key never recorded — only this pointer can say which dependency changed (`invalidationsOf`).
 */
export interface ReplayLast {
  readonly schema: typeof REPLAY_ENTRY_SCHEMA;
  readonly kind: ReplayKind;
  readonly manifest: ReplayManifest;
  readonly recordedAt: string;
}

/** The file of the pointer: its kind, and the suite and the judge it is for. */
export const replayLastFileOf = (kind: ReplayKind, suite: string, judge: string | null): string =>
  `replay-last-${kind}-${canonicalDigest({ kind, suite, judge }).slice(0, 32)}.json`;

const LastSchema = z.strictObject({
  schema: z.number(),
  kind: z.enum(["run", "step", "judge"]),
  manifest: ManifestSchema,
  recordedAt: z.string(),
});

/** The manifest a pointer holds, or `undefined` for anything that is not one this code wrote. */
export function lastManifestOf(raw: unknown, kind: ReplayKind): ReplayManifest | undefined {
  const read = LastSchema.safeParse(raw);
  if (!read.success || read.data.schema !== REPLAY_ENTRY_SCHEMA || read.data.kind !== kind)
    return undefined;
  const { parts, unpinned } = read.data.manifest;
  return [...Object.keys(parts), ...Object.keys(unpinned)].every(isPortablePartName)
    ? replayManifestOf(parts, unpinned)
    : undefined;
}
