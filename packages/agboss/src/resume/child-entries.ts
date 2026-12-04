import type { RestingPoint } from "./resume-problems.js";
import { restingProblems } from "./resume-relation.js";
import type { ResumeSnapshot } from "./resume-snapshot.js";

/**
 * Where a child can be launched from, and whether another build may continue it (#1465, ADR-0043): the points of
 * the claim of a queued child. An `entryKey` names the point — the tree's root workflow, the workflow that holds the
 * launching node, and that node — and the claim's allowlist is the entries of a snapshot at which the claimer's snapshot
 * has no problem, at the launching node of the parent and at the start of the child.
 */

/** One launch of a child: the root of the tree, the workflow and node that launch it, the child workflow. */
export interface ChildEntry {
  readonly root: string;
  readonly parent: string;
  readonly node: string;
  readonly child: string;
}

/** The canonical name of a launch point: `"${rootWorkflow}:${parentWorkflow}:${launchingNode}"`. */
export const entryKeyOf = (entry: Pick<ChildEntry, "root" | "parent" | "node">): string =>
  `${entry.root}:${entry.parent}:${entry.node}`;

/** The workflows a workflow launches as children, by the nodes that launch them. */
function childrenOf(snapshot: ResumeSnapshot, workflow: string): readonly string[] {
  const contract = snapshot.workflows[workflow];
  if (contract === undefined) return [];
  return Object.values(contract.nodes).flatMap((node) =>
    node.child === undefined ? [] : [node.child.workflow],
  );
}

/** The workflows a tree rooted at `root` holds: the root and every child below it, however deep. */
function treeOf(snapshot: ResumeSnapshot, root: string): ReadonlySet<string> {
  const seen = new Set<string>([root]);
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop())
    for (const child of childrenOf(snapshot, next))
      if (!seen.has(child)) {
        seen.add(child);
        pending.push(child);
      }
  return seen;
}

/** Every launch of a child a snapshot's workflows can make, under every root whose tree holds the launching workflow. */
export function childEntriesOf(snapshot: ResumeSnapshot): readonly ChildEntry[] {
  const entries: ChildEntry[] = [];
  for (const root of Object.keys(snapshot.workflows))
    for (const parent of treeOf(snapshot, root))
      for (const [node, found] of Object.entries(snapshot.workflows[parent]?.nodes ?? {}))
        if (found.child !== undefined)
          entries.push({ root, parent, node, child: found.child.workflow });
  return entries;
}

/** The points a queued child is continued from: the launching node of its parent and each start of the child. */
function pointsOf(old: ResumeSnapshot, entry: ChildEntry): readonly RestingPoint[] {
  const starts = old.workflows[entry.child]?.starts ?? [];
  return [
    { workflow: entry.parent, node: entry.node },
    ...starts.map((node) => ({ workflow: entry.child, node })),
  ];
}

/**
 * Whether a child queued under `old` at `entry` may be continued by a build of `next`: none of the two points has a
 * problem — the launching node of the parent (its outputs, contexts, what is handed down) and the start of the child
 * (its input, its policies and ceilings) — both read with the root of the tree.
 */
export const mayContinueEntry = (
  old: ResumeSnapshot,
  next: ResumeSnapshot,
  entry: ChildEntry,
): boolean =>
  pointsOf(old, entry).every((point) => restingProblems(old, next, point, entry.root).length === 0);

/** The keys of the entries of `old` that a build of `next` may continue. */
export const compatibleEntryKeys = (old: ResumeSnapshot, next: ResumeSnapshot): readonly string[] =>
  childEntriesOf(old)
    .filter((entry) => mayContinueEntry(old, next, entry))
    .map(entryKeyOf);
