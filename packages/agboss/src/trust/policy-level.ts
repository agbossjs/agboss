import { canonicalDigest } from "./canonical.js";
import { ChangeKind, type SigningMode, type VerifiedRecord } from "./ledger.js";
import { headsOf } from "./ledger-state.js";
import { verifyLedger } from "./ledger-verify.js";
import type { VerifiedRegistry } from "./registry.js";

/**
 * The signature level the approved project policy requires (#1467, #1466 decision 11), read by walking the
 * policy's chain in order: an approval counts only when its batch meets the level the approval before it
 * required (hardware for the first). A forked head, a retired head, or a record without a signature part is
 * the strictest level; the declared level is never a fallback for any of them.
 */

const LEVELS: readonly SigningMode[] = ["none", "ssh-key", "hardware"];
const POLICY_ITEM = "project-policy";

const stricter = (a: SigningMode, b: SigningMode): SigningMode =>
  LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b;

/** The level an approval named: its `signature` part digest; none when it does not name one. */
const levelNamedBy = (record: VerifiedRecord): SigningMode | undefined => {
  const recorded = record.entry.parts?.signature;
  return LEVELS.find((level) => canonicalDigest(level) === recorded);
};

/** `undefined` while the policy was never approved. */
export function approvedSigningLevelOf(
  ledgerText: string,
  registry: VerifiedRegistry,
): SigningMode | undefined {
  // signatures verified, the level not applied: the chain is read from here, each record is checked at its own level below
  const lenient = verifyLedger(ledgerText, registry, "none");
  const heads = headsOf(lenient.records).get(POLICY_ITEM);
  if (heads === undefined) return undefined;
  const [head] = heads;
  if (heads.length > 1 || head === undefined || head.entry.changeKind === ChangeKind.Retire)
    return "hardware";
  const verifiedAt = new Map<SigningMode, ReadonlySet<string>>();
  const holdsAt = (level: SigningMode, recordId: string): boolean => {
    let ids = verifiedAt.get(level);
    if (ids === undefined) {
      ids = new Set(verifyLedger(ledgerText, registry, level).records.keys());
      verifiedAt.set(level, ids);
    }
    return ids.has(recordId);
  };
  const walked = new Map<string, { accepted: boolean; level: SigningMode }>();
  const walk = (record: VerifiedRecord): { accepted: boolean; level: SigningMode } => {
    const known = walked.get(record.entry.recordId);
    if (known !== undefined) return known;
    const before = record.entry.previousRecordIds.map((id) => lenient.records.get(id));
    let required: SigningMode = "hardware";
    let sound = true;
    if (before.length > 0) required = "none";
    for (const previous of before) {
      if (previous === undefined) {
        required = "hardware";
        sound = false;
        continue;
      }
      const one = walk(previous);
      required = stricter(required, one.level);
      sound &&= one.accepted;
    }
    const named = levelNamedBy(record);
    const retire = record.entry.changeKind === ChangeKind.Retire;
    const accepted = sound && holdsAt(required, record.entry.recordId);
    const result = {
      accepted,
      level: accepted ? (retire ? "hardware" : (named ?? "hardware")) : required,
    } as const;
    walked.set(record.entry.recordId, result);
    return result;
  };
  return walk(head).level;
}
