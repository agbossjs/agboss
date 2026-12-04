import { canonicalDigest } from "./canonical.js";
import { ChangeKind, type SigningMode, type VerifiedRecord } from "./ledger.js";
import { verifyLedger } from "./ledger-verify.js";
import type { VerifiedRegistry } from "./registry.js";

/**
 * The signature level the approved project policy requires (#1467, #1466 decision 11), read by walking the
 * policy's chain in order: an approval counts only when its batch meets the level the approval before it
 * required (`start` for the first: the level the project declares, hardware by default). A forked head, a retired head, or a record without a signature part is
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

interface Walked {
  readonly accepted: boolean;
  readonly level: SigningMode;
}

/** One walk down the chain: each record checked at the level the one before it required. */
class PolicyWalk {
  private readonly walked = new Map<string, Walked>();
  private readonly verifiedAt = new Map<SigningMode, ReadonlySet<string>>();

  constructor(
    private readonly ledgerText: string,
    private readonly registry: VerifiedRegistry,
    private readonly own: ReadonlyMap<string, VerifiedRecord>,
    private readonly start: SigningMode,
  ) {}

  /** Whether the batch of `recordId` verifies at `level`. */
  private holdsAt(level: SigningMode, recordId: string): boolean {
    let ids = this.verifiedAt.get(level);
    if (ids === undefined) {
      ids = new Set(verifyLedger(this.ledgerText, this.registry, level).records.keys());
      this.verifiedAt.set(level, ids);
    }
    return ids.has(recordId);
  }

  /** The level the predecessors of a record require, and whether every one of them was accepted. */
  private requiredBy(record: VerifiedRecord): Walked {
    const before = record.entry.previousRecordIds.map((id) => this.own.get(id));
    let required: SigningMode = before.length > 0 ? "none" : this.start;
    let sound = true;
    for (const previous of before) {
      const one =
        previous === undefined
          ? { accepted: false, level: "hardware" as const }
          : this.of(previous);
      required = stricter(required, one.level);
      sound &&= one.accepted;
    }
    return { accepted: sound, level: required };
  }

  /** What a record is: accepted or not, and the level that holds after it. */
  of(record: VerifiedRecord): Walked {
    const known = this.walked.get(record.entry.recordId);
    if (known !== undefined) return known;
    const required = this.requiredBy(record);
    const accepted = required.accepted && this.holdsAt(required.level, record.entry.recordId);
    const retire = record.entry.changeKind === ChangeKind.Retire;
    const named = retire ? undefined : levelNamedBy(record);
    const result: Walked = {
      accepted,
      level: accepted ? (named ?? "hardware") : required.level,
    };
    this.walked.set(record.entry.recordId, result);
    return result;
  }
}

/** `undefined` while the policy was never approved. */
export function approvedSigningLevelOf(
  ledgerText: string,
  registry: VerifiedRegistry,
  start: SigningMode = "hardware",
): SigningMode | undefined {
  // signatures verified, the level not applied: the chain is read from here, each record is checked at its own level
  const lenient = verifyLedger(ledgerText, registry, "none");
  // only this item's own records and only links between them: a pointer at another item's record
  // neither hides a head nor makes one
  const own = new Map([...lenient.records].filter(([, one]) => one.entry.itemId === POLICY_ITEM));
  if (own.size === 0) return undefined;
  const replaced = new Set([...own.values()].flatMap((one) => one.entry.previousRecordIds));
  const heads = [...own.values()].filter((one) => !replaced.has(one.entry.recordId));
  const [head] = heads;
  if (heads.length !== 1 || head === undefined || head.entry.changeKind === ChangeKind.Retire)
    return "hardware";
  return new PolicyWalk(ledgerText, registry, own, start).of(head).level;
}
