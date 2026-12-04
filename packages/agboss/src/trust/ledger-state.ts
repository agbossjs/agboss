import {
  ChangeKind,
  ledgerFinding,
  LedgerCode,
  type LedgerFinding,
  type VerifiedLedger,
  type VerifiedRecord,
} from "./ledger.js";

/**
 * What an item is, derived from the ledger (#1467): `draft`, `approved`, `stale`, `retired`, `orphaned` or
 * `forked`, and the findings the gate reports for the ones that hold it. A branch only appends to the ledger
 * of its base; two branches that signed one item leave a fork.
 */

/** What an item is, derived. */
export enum ItemState {
  /** No approval: a machine made it or a hand wrote it. */
  Draft = "draft",
  /** The head holds the current surface hash and a live approver signed it. */
  Approved = "approved",
  /** It was approved and its surface changed since (or its signer was revoked, or it was put back to an older content). */
  Stale = "stale",
  /** It has a retirement record at the head of its chain. */
  Retired = "retired",
  /** It was approved, was removed, and has no retirement record. */
  Orphaned = "orphaned",
  /** Two heads: two branches signed it; one entry naming both closes it. */
  Forked = "forked",
}

/** One item's derived state. */
export interface ItemStatus {
  readonly itemId: string;
  readonly state: ItemState;
  /** The surface hash now; none for an item that is gone. */
  readonly current?: string;
  /** The record in force (the head); for a fork, every head. */
  readonly heads: readonly VerifiedRecord[];
  readonly why?: "surface-changed" | "source-changed" | "signer-revoked";
}

/** What is asked of one item now: its id, the surface hash it has and — for a case, a suite's policy or a judge — its source digest. */
export interface CurrentItem {
  readonly itemId: string;
  /** None where the surface was not computed (`compare: "source"`: the gate of a pull request hashes no loaded suite). */
  readonly hash?: string;
  /** The source digest the item has now (#1467); none for a kind that has none, or for one the analyzer could not vouch for (it is then stale, never approved). */
  readonly sourceDigest?: string;
}

/** What an item is held to: both hashes of its approval (`both`, the default), or only the source digest, which is all a gate that loads no code can compute (`source`). */
export interface DeriveOptions {
  readonly compare?: "both" | "source";
}

/** The heads of every item's chain. */
export function headsOf(
  records: ReadonlyMap<string, VerifiedRecord>,
): ReadonlyMap<string, readonly VerifiedRecord[]> {
  const replaced = new Set([...records.values()].flatMap((one) => one.entry.previousRecordIds));
  const heads = new Map<string, VerifiedRecord[]>();
  for (const one of records.values()) {
    if (replaced.has(one.entry.recordId)) continue;
    heads.set(one.entry.itemId, [...(heads.get(one.entry.itemId) ?? []), one]);
  }
  return heads;
}

function statusOf(
  item: CurrentItem,
  heads: readonly VerifiedRecord[],
  compare: "both" | "source",
): ItemStatus {
  const [head] = heads;
  const status = (state: ItemState, why?: ItemStatus["why"]): ItemStatus => ({
    itemId: item.itemId,
    state,
    ...(item.hash === undefined ? {} : { current: item.hash }),
    heads,
    ...(why === undefined ? {} : { why }),
  });
  if (head === undefined) return status(ItemState.Draft);
  if (heads.length > 1) return status(ItemState.Forked);
  if (head.signer.status === "revoked") return status(ItemState.Stale, "signer-revoked");
  if (head.entry.changeKind === ChangeKind.Retire) return status(ItemState.Retired);
  // a record without a source digest, or an item with none now, never equals one that has it: it is stale
  if (compare === "both" && head.entry.surfaceHash !== item.hash)
    return status(ItemState.Stale, "surface-changed");
  return head.entry.sourceDigest === item.sourceDigest
    ? status(ItemState.Approved)
    : status(ItemState.Stale, "source-changed");
}

/**
 * The id of the item a suite's baseline waivers are recorded under (#864): `baseline:<suite>`. A baseline is a file,
 * not a surface — its records are waivers that expire, never an approval of a surface — so it has no state here.
 */
export const baselineItemIdOf = (suite: string): string => `baseline:${suite}`;

const isBaselineItem = (itemId: string): boolean => itemId.startsWith("baseline:");

/** Derives the state of every item that is, or was, in the project. */
export function deriveStates(
  ledger: VerifiedLedger,
  current: readonly CurrentItem[],
  options: DeriveOptions = {},
): readonly ItemStatus[] {
  const heads = headsOf(ledger.records);
  const now = new Map(current.map((one) => [one.itemId, one]));
  const compare = options.compare ?? "both";
  const out = new Map<string, ItemStatus>(
    [...now].map(([itemId, item]) => [itemId, statusOf(item, heads.get(itemId) ?? [], compare)]),
  );
  for (const [itemId, own] of heads) {
    if (now.has(itemId) || isBaselineItem(itemId)) continue;
    // a retirement a revoked key signed does not retire: an item deleted with such a record is still orphaned
    const retired = own.every(
      (one) => one.entry.changeKind === ChangeKind.Retire && one.signer.status !== "revoked",
    );
    out.set(itemId, {
      itemId,
      state: retired ? ItemState.Retired : ItemState.Orphaned,
      heads: own,
    });
  }
  return [...out.keys()].sort().flatMap(
    (itemId) =>
      // Stryker disable next-line ArrayDeclaration: equivalent: every key of the map has its status
      out.get(itemId) ?? [],
  );
}

const idsOf = (status: Pick<ItemStatus, "heads">): string =>
  status.heads.map((one) => one.entry.recordId).join(", ");

function staleFinding(status: ItemStatus): LedgerFinding {
  const head = status.heads[0];
  const because =
    status.why === "signer-revoked"
      ? " (its signer was revoked)"
      : status.why === "source-changed"
        ? " (its source code changed)"
        : "";
  return ledgerFinding(
    LedgerCode.Stale,
    `${status.itemId} changed since record ${head?.entry.recordId ?? "?"} approved it${because}: it holds the gate until it is signed again`,
    { itemId: status.itemId, ...(head === undefined ? {} : { recordId: head.entry.recordId }) },
  );
}

const forkedFinding = (status: Pick<ItemStatus, "itemId" | "heads">): LedgerFinding =>
  ledgerFinding(
    LedgerCode.Forked,
    `${status.itemId} has ${String(status.heads.length)} approval heads (${idsOf(status)}): one signature over its current surface that names both closes it`,
    { itemId: status.itemId },
  );

/**
 * The fork of every item that has two heads, whatever the item is — a baseline's waivers included, which `deriveStates` leaves out
 * (#1467): the gate of a pull request holds each of them, since a fork is two branches that both signed.
 */
export const forkFindingsOf = (
  records: ReadonlyMap<string, VerifiedRecord>,
): readonly LedgerFinding[] =>
  [...headsOf(records)]
    .filter(([, own]) => own.length > 1)
    .map(([itemId, own]) => forkedFinding({ itemId, heads: own }))
    .sort((a, b) => ((a.itemId ?? "") < (b.itemId ?? "") ? -1 : 1));

const draftFinding = (status: ItemStatus, hasBaseline: boolean): LedgerFinding =>
  ledgerFinding(
    LedgerCode.Unsigned,
    `${status.itemId} has no approval${hasBaseline ? "" : " (the project has no baseline yet: it counts, with this notice)"}`,
    { itemId: status.itemId },
    hasBaseline ? "error" : "warning",
  );

/** The finding of one status, when its state holds the gate. */
function findingOf(status: ItemStatus, hasBaseline: boolean): LedgerFinding | undefined {
  switch (status.state) {
    case ItemState.Stale:
      return staleFinding(status);
    case ItemState.Orphaned:
      return ledgerFinding(
        LedgerCode.Orphaned,
        `${status.itemId} was approved and is gone, and nothing retired it`,
        { itemId: status.itemId },
      );
    case ItemState.Forked:
      return forkedFinding(status);
    case ItemState.Draft:
      // a proposed intent change decides nothing until it is signed (#1449): it is no unsigned item of the gate
      return status.itemId.startsWith("intent-change:")
        ? undefined
        : draftFinding(status, hasBaseline);
  }
  return undefined;
}

/** The findings of a set of statuses, the way the gate reports them: stale, orphaned, forked and — when the project has a baseline — unsigned. */
export function findingsOfStatuses(
  statuses: readonly ItemStatus[],
  options: { readonly hasBaseline: boolean },
): readonly LedgerFinding[] {
  return statuses.flatMap((status) => findingOf(status, options.hasBaseline) ?? []);
}

/** The lines of `base` that `current` lacks: a branch only appends (#1467 AC11). */
export function linesMissingFrom(baseText: string, currentText: string): readonly string[] {
  const lines = (text: string): string[] =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  const have = new Set(lines(currentText));
  return lines(baseText).filter((line) => !have.has(line));
}

function batchIdOf(line: string): string {
  try {
    return (JSON.parse(line) as { batchId?: string }).batchId ?? "(unreadable)";
  } catch {
    return "(unreadable)";
  }
}

/** `[eval.ledger-not-appended]` for each line of the base ledger the branch lacks, naming its batch. */
export function notAppendedFindings(
  baseText: string,
  currentText: string,
): readonly LedgerFinding[] {
  return linesMissingFrom(baseText, currentText).map((line) => {
    const id = batchIdOf(line);
    return ledgerFinding(
      LedgerCode.NotAppended,
      `the ledger of the base branch has batch ${id}, which this branch lacks: a branch only appends`,
      { batchId: id },
    );
  });
}
