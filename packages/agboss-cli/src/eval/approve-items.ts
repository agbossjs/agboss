import {
  ChangeKind,
  isInvariantCohort,
  isRetirement,
  type ItemStatus,
  type ItemToSign,
  SurfaceKind,
  type Surface,
  type VerifiedRecord,
} from "@agboss/core/internal";
import { usageError } from "../cli/errors.js";
import { baseCohortsOf, isInvariantItem } from "./approve-intent.js";
import { signedSourceOf } from "./source-digest/sourced.js";
import type { SourceProblem } from "./source-digest/static-digests.js";

/** The entries of a signature (#1467, #1449): what each item is signed as, and the retirement of one. */

/** What a signature of a case records of it besides its surface (#1449): the cohorts it is in, and whether it guards an invariant. */
const labelsOf = (
  surface: Surface,
  cohorts: readonly string[] | undefined,
): Pick<ItemToSign, "cohorts" | "isInvariant"> =>
  surface.kind !== SurfaceKind.Case || cohorts === undefined
    ? {}
    : { cohorts, ...(cohorts.some(isInvariantCohort) ? { isInvariant: true } : {}) };

/** The nodes a signature of a case or a suite's policy records (#1589). */
const nodesOf = (
  surface: Surface,
  nodes: readonly string[] | undefined,
): Pick<ItemToSign, "nodes"> =>
  (surface.kind === SurfaceKind.Case || surface.kind === SurfaceKind.SuitePolicy) &&
  nodes !== undefined &&
  nodes.length > 0
    ? { nodes }
    : {};

/** The entry of a signature over an item's current surface, naming every head it replaces. */
const approval = (
  surface: Surface,
  previous: readonly VerifiedRecord[],
  problems: readonly SourceProblem[],
  how: {
    readonly kind: ChangeKind;
    readonly reason: string | undefined;
    readonly intentChangeId?: string;
    readonly cohorts?: readonly string[];
    readonly nodes?: readonly string[];
  },
): ItemToSign => ({
  itemId: surface.itemId,
  itemKind: surface.kind,
  surfaceHash: surface.hash,
  ...signedSourceOf(surface, problems),
  parts: surface.parts,
  previous,
  changeKind: how.kind,
  ...(how.reason === undefined ? {} : { reason: how.reason }),
  ...(how.intentChangeId === undefined ? {} : { intentChangeId: how.intentChangeId }),
  ...labelsOf(surface, how.cohorts),
  ...nodesOf(surface, how.nodes),
});

/** What the chosen items are signed as: the kind asked for, `semantic` under `intent` for those that change what is right. */
export function itemsToSign(
  found: {
    readonly surfaces: ReadonlyMap<string, Surface>;
    readonly cohorts: ReadonlyMap<string, readonly string[]>;
    readonly nodes?: ReadonlyMap<string, readonly string[]>;
    readonly sourceProblems: readonly SourceProblem[];
  },
  chosen: readonly ItemStatus[],
  how: {
    readonly kind: ChangeKind;
    readonly reason: string | undefined;
    readonly semanticIds: ReadonlySet<string>;
    readonly intentChangeId: string | undefined;
  },
): ItemToSign[] {
  return chosen.flatMap((one) => {
    const surface = found.surfaces.get(one.itemId);
    if (surface === undefined) return [];
    const cohorts = found.cohorts.get(one.itemId);
    const semantic = how.intentChangeId !== undefined && how.semanticIds.has(one.itemId);
    return [
      approval(surface, one.heads, found.sourceProblems, {
        reason: how.reason,
        cohorts,
        nodes: found.nodes?.get(one.itemId),
        ...(semantic
          ? { kind: ChangeKind.Semantic, intentChangeId: how.intentChangeId }
          : { kind: how.kind }),
      }),
    ];
  });
}

/** The nodes the live records of an item recorded, kept on its retirement (#1589); none when they recorded none. */
const recordedNodesOf = (live: readonly VerifiedRecord[]): Pick<ItemToSign, "nodes"> =>
  live.some((one) => one.entry.nodes !== undefined)
    ? { nodes: [...new Set(live.flatMap((one) => one.entry.nodes ?? []))].sort() }
    : {};

/** The retirement record of one item: its heads, the surface it last had, and — for a case or a suite's policy — the intent change it is retired under (#1449). */
export function retirement(
  id: string,
  heads: ReadonlyMap<string, readonly VerifiedRecord[]>,
  surfaces: ReadonlyMap<string, Surface>,
  reason: string,
  intentChangeId: string | undefined,
  changeKind: ChangeKind,
): ItemToSign {
  const previous = heads.get(id) ?? [];
  const last = previous[0];
  if (last === undefined)
    throw usageError("eval deprecate", "usage.option-value", `${id} has no approval to retire`);
  const surface = surfaces.get(id);
  const live = previous.filter((one) => !isRetirement(one.entry.changeKind));
  const cohorts = baseCohortsOf(live);
  return {
    itemId: id,
    itemKind: surface?.kind ?? last.entry.itemKind,
    surfaceHash: surface?.hash ?? last.entry.surfaceHash,
    previous,
    changeKind,
    reason,
    ...(intentChangeId === undefined ? {} : { intentChangeId }),
    ...(live.some((one) => one.entry.cohorts !== undefined) ? { cohorts } : {}),
    ...recordedNodesOf(live),
    ...(isInvariantItem(live, undefined) ? { isInvariant: true } : {}),
  };
}
