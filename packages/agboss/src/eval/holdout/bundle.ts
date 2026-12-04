import { canonicalJson, sha256Hex } from "../../trust/canonical.js";
import { parseDatasetRecords } from "../suite/dataset-records.js";

/**
 * A set of hidden cases (#1468, decision 127): the pure-data records of `casesFrom` (#888) — JSONL or YAML, never code —
 * each with a unique `name`. Its identity is the SHA-256 of its canonical text (records sorted by name, canonical JSON),
 * so the same cases in another order or another format are the same set, and any change of a case is another set.
 */

/** One hidden case: its record, and the two names the signed state uses — never the case's own name or content. */
export interface HoldoutCase {
  readonly name: string;
  readonly record: Readonly<Record<string, unknown>>;
  /** The SHA-256 of the record's canonical text: what a custodian signs of it. */
  readonly surfaceHash: string;
  /** `h-` and the head of the surface hash: how the signed state and the report name a case. */
  readonly id: string;
}

/** A set of hidden cases. */
export interface HoldoutBundle {
  readonly cases: readonly HoldoutCase[];
  /** The canonical text the digest is of: one record a line, in the order of the names. */
  readonly text: string;
  readonly digest: string;
}

/** Why a set cannot be read: a stable word, never a piece of the text. */
export enum BundleProblem {
  Unreadable = "unreadable",
  Empty = "empty",
  NotARecord = "not-a-record",
  NoName = "no-name",
  DuplicateName = "duplicate-name",
}

export type BundleRead = { readonly bundle: HoldoutBundle } | { readonly problem: BundleProblem };

/** The id a hidden case is known by outside the store. */
export const caseIdOf = (surfaceHash: string): string => `h-${surfaceHash.slice(0, 24)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The set of these records. */
export function bundleOfRecords(records: readonly unknown[]): BundleRead {
  if (records.length === 0) return { problem: BundleProblem.Empty };
  const cases: HoldoutCase[] = [];
  const names = new Set<string>();
  for (const record of records) {
    if (!isRecord(record)) return { problem: BundleProblem.NotARecord };
    const { name } = record;
    if (typeof name !== "string" || name === "") return { problem: BundleProblem.NoName };
    if (names.has(name)) return { problem: BundleProblem.DuplicateName };
    names.add(name);
    let text: string;
    try {
      text = canonicalJson(record);
    } catch {
      return { problem: BundleProblem.Unreadable };
    }
    const surfaceHash = sha256Hex(text);
    cases.push({ name, record, surfaceHash, id: caseIdOf(surfaceHash) });
  }
  // by code point, so no locale decides which set a digest names
  // the records' canonical lines in the order of their code units: one order whatever the order or the format they came in
  const text = `${cases
    .map((one) => canonicalJson(one.record))
    .sort()
    .join("\n")}\n`;
  return { bundle: { cases, text, digest: sha256Hex(text) } };
}

/** The set a dataset text holds; `path` gives the format (`.jsonl`, `.yaml`, `.yml`). */
export function readBundle(path: string, text: string): BundleRead {
  const read = parseDatasetRecords(path, text);
  return "problem" in read ? { problem: BundleProblem.Unreadable } : bundleOfRecords(read.records);
}

/** The set a store holds under a digest: the canonical text, which must be the text of that digest. */
export function readStoredBundle(text: string, digest: string): BundleRead {
  const read = readBundle("bundle.jsonl", text);
  // the stored text is the canonical text and nothing else: a reformatted or tampered file is no set of this digest
  return "bundle" in read && read.bundle.digest === digest && read.bundle.text === text
    ? read
    : { problem: BundleProblem.Unreadable };
}

/** The set without one case; the case itself; none when the set has no case of that id or would be left empty. */
export function withoutCase(
  bundle: HoldoutBundle,
  id: string,
): { readonly burned: HoldoutCase; readonly remaining: HoldoutBundle } | undefined {
  const burned = bundle.cases.find((one) => one.id === id);
  if (burned === undefined) return undefined;
  const rest = bundleOfRecords(
    bundle.cases.filter((one) => one.id !== id).map((one) => one.record),
  );
  return "bundle" in rest ? { burned, remaining: rest.bundle } : undefined;
}

/**
 * The set a store holds under `digest`, when it is also the set the custodian signed: the text is the canonical text of that digest,
 * and its cases are exactly the signed ones, each with the surface hash that was signed. Anything else — a text swapped, a case
 * rewritten, one added or one missing — is no set the custodian signed.
 */
export function signedBundleOf(
  text: string | undefined,
  digest: string,
  signed: readonly { readonly id: string; readonly surfaceHash: string }[],
): HoldoutBundle | undefined {
  const read = text === undefined ? undefined : readStoredBundle(text, digest);
  if (read === undefined || !("bundle" in read)) return undefined;
  const known = new Map(signed.map((one) => [one.id, one.surfaceHash]));
  const matches =
    read.bundle.cases.length === signed.length &&
    read.bundle.cases.every((one) => known.get(one.id) === one.surfaceHash);
  return matches ? read.bundle : undefined;
}
