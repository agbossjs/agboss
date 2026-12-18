import { randomUUID } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import {
  ChangeKind,
  ledgerPayloadOf,
  recordIdOf,
  type LedgerBatch,
  type ApprovalLedgerEntry,
  type LedgerPayload,
  type VerifiedRecord,
} from "./ledger.js";
import { ItemState, type ItemStatus } from "./ledger-state.js";
import { diffParts } from "./surface.js";

/**
 * Batches and what a person reads before signing one (#1467 AC2, AC13): the entries for a set of items,
 * each naming the records it replaces, and the changes grouped by meaning so that 800 items with three
 * distinct changes are three things to read, each with its count.
 */

/** An item to sign: what it is now and the records it replaces (every head, so a fork closes). */
export interface ItemToSign {
  readonly itemId: string;
  readonly itemKind: string;
  readonly surfaceHash: string;
  /** A case's, a suite policy's or a judge's source digest (#1467); none for the other kinds. */
  readonly sourceDigest?: string;
  readonly parts?: Readonly<Record<string, string>>;
  readonly previous: readonly VerifiedRecord[];
  readonly changeKind: ChangeKind;
  readonly reason?: string;
  readonly intentChangeId?: string;
  readonly isInvariant?: boolean;
  /** A case's cohorts now (#1449). */
  readonly cohorts?: readonly string[];
  /** The nodes of a case or a suite policy now (#1589). */
  readonly nodes?: readonly string[];
  /** A `ChangeKind.Rename` (#1031): the item id the old one became. */
  readonly renamedTo?: string;
  /** A waiver (`ChangeKind.Waiver`, #864): the baseline's metrics as they were before the loosening, by metric. */
  readonly preLooseningMetric?: Readonly<Record<string, number>>;
  /** A waiver: when it stops, an ISO 8601 instant; a waiver with none is no waiver. */
  readonly expiresAt?: string;
}

/** What a signature records of an item's scope: its cohorts, its nodes, the item it was renamed to. */
const labelsOf = (
  one: Pick<ItemToSign, "cohorts" | "nodes" | "renamedTo">,
): Pick<ApprovalLedgerEntry, "cohorts" | "nodes" | "renamedTo"> => ({
  ...(one.cohorts === undefined ? {} : { cohorts: one.cohorts }),
  ...(one.nodes === undefined ? {} : { nodes: one.nodes }),
  ...(one.renamedTo === undefined ? {} : { renamedTo: one.renamedTo }),
});

/** The unsigned batch for `items`: the payload a signature covers. */
export function batchPayloadOf(
  registryGenesisHash: string,
  signerFingerprint: string,
  timestamp: string,
  items: readonly ItemToSign[],
  batchId: string = randomUUID(),
): LedgerPayload {
  const entries: ApprovalLedgerEntry[] = items.map((one) => {
    const base = {
      itemId: one.itemId,
      surfaceHash: one.surfaceHash,
      ...(one.sourceDigest === undefined ? {} : { sourceDigest: one.sourceDigest }),
      previousRecordIds: one.previous.map((record) => record.entry.recordId).sort(),
      changeKind: one.changeKind,
    };
    return {
      recordId: recordIdOf(batchId, base),
      itemKind: one.itemKind,
      ...base,
      ...(one.parts === undefined ? {} : { parts: one.parts }),
      ...(one.reason === undefined ? {} : { reason: one.reason }),
      ...(one.intentChangeId === undefined ? {} : { intentChangeId: one.intentChangeId }),
      ...(one.isInvariant === undefined ? {} : { isInvariant: one.isInvariant }),
      ...labelsOf(one),
      ...(one.preLooseningMetric === undefined
        ? {}
        : { preLooseningMetric: one.preLooseningMetric }),
      ...(one.expiresAt === undefined ? {} : { expiresAt: one.expiresAt }),
    };
  });
  return { batchId, registryGenesisHash, signer: signerFingerprint, timestamp, entries };
}

/** A signed batch as the ledger's next line (no trailing newline). */
export const lineOfBatch = (payload: LedgerPayload, signature: string): string =>
  JSON.stringify({ ...payload, signature } satisfies LedgerBatch);

/** What a signer is asked to read: the text the signature covers is `ledgerPayloadOf`. */
export const textToSign = (payload: LedgerPayload): string => ledgerPayloadOf(payload);

/** One distinct change and the items it touches. */
export interface ChangeGroup {
  /** What changed, by meaning: the parts and the digests they went between. */
  readonly kind: string;
  readonly itemKind: string;
  /** The parts that changed, or `["(new)"]` for an item with no approval, `["(removed)"]` for one that is gone. */
  readonly parts: readonly string[];
  readonly count: number;
  readonly itemIds: readonly string[];
}

/** An item waiting for a signature with what it was when last approved. */
export interface Waiting {
  readonly itemId: string;
  readonly itemKind: string;
  readonly state: ItemState;
  readonly parts?: Readonly<Record<string, string>>;
  readonly before?: Readonly<Record<string, string>>;
  /** When its last approval was made; none for a draft. */
  readonly since?: string;
}

/** Groups what waits by the meaning of its change: the same parts moved between the same digests are one change. */
export function groupChanges(waiting: readonly Waiting[]): readonly ChangeGroup[] {
  const groups = new Map<
    string,
    { group: Omit<ChangeGroup, "count" | "itemIds">; ids: string[] }
  >();
  for (const one of waiting) {
    const described = describe(one);
    const key = canonicalJson({ itemKind: one.itemKind, ...described.key });
    const found = groups.get(key);
    if (found === undefined)
      groups.set(key, {
        group: { kind: described.kind, itemKind: one.itemKind, parts: described.parts },
        ids: [one.itemId],
      });
    else found.ids.push(one.itemId);
  }
  return [...groups.values()]
    .map(({ group, ids }) => ({ ...group, count: ids.length, itemIds: ids.sort() }))
    .sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : 1));
}

function describe(one: Waiting): {
  kind: string;
  parts: readonly string[];
  key: Record<string, unknown>;
} {
  if (one.state === ItemState.Draft)
    // Stryker disable next-line BooleanLiteral: equivalent: every new item carries the same value, and only a key that differs between kinds of change separates groups
    return { kind: "new: no approval yet", parts: ["(new)"], key: { new: true } };
  if (one.state === ItemState.Orphaned)
    return {
      kind: "removed with no retirement record",
      parts: ["(removed)"],
      // Stryker disable next-line BooleanLiteral: equivalent: every removed item carries the same value, and only a key that differs between kinds of change separates groups
      key: { removed: true },
    };
  const { before, parts } = one;
  if (parts === undefined || before === undefined)
    return {
      kind: "changed (the approved parts are not recorded)",
      parts: ["(unknown)"],
      key: { unknown: parts },
    };
  const diff = diffParts(before, parts);
  const moves = [...diff.changed, ...diff.added, ...diff.removed].sort();
  // the parts are the same and the item is stale: its source digest moved (a helper, an import, top-level code)
  if (moves.length === 0)
    // Stryker disable next-line BooleanLiteral: equivalent: every source-only item carries the same value, and only a key that differs between kinds of change separates groups
    return { kind: "changed: source code", parts: ["(source)"], key: { source: true } };
  return {
    kind: `changed: ${moves.join(", ")}`,
    parts: moves,
    key: Object.fromEntries(
      moves.map((name) => [name, [before[name] ?? null, parts[name] ?? null]]),
    ),
  };
}

const WAITING: ReadonlySet<ItemState> = new Set([
  ItemState.Draft,
  ItemState.Stale,
  ItemState.Orphaned,
  ItemState.Forked,
]);

/** What a surface says of itself: its kind and the digests of its parts. */
export interface SurfaceParts {
  readonly kind: string;
  readonly parts: Readonly<Record<string, string>>;
}

function waitingItem(one: ItemStatus, surfaces: ReadonlyMap<string, SurfaceParts>): Waiting {
  const now = surfaces.get(one.itemId);
  const head = one.heads[0];
  return {
    itemId: one.itemId,
    itemKind: now?.kind ?? head?.entry.itemKind ?? "unknown",
    state: one.state,
    ...(now === undefined ? {} : { parts: now.parts }),
    ...(head?.entry.parts === undefined ? {} : { before: head.entry.parts }),
    ...(head === undefined ? {} : { since: head.batch.timestamp }),
  };
}

/** The items that wait for a signature, with the parts they had when last approved. */
export const waitingOf = (
  statuses: readonly ItemStatus[],
  surfaces: ReadonlyMap<string, SurfaceParts>,
): readonly Waiting[] =>
  statuses.filter((one) => WAITING.has(one.state)).map((one) => waitingItem(one, surfaces));
