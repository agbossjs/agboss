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

/**
 * The entry of a child only a build of the very snapshot it was queued under may claim (#1614): another build that may continue it from
 * there met an answer its form does not take. A claimer lists it for its own snapshot alone, never for one it proved compatible.
 */
export const ownSnapshotKeyOf = (entryKey: string): string => `${entryKey}!own-snapshot`;

/** Whether a queued child waits for a build of the snapshot it was queued under (`ownSnapshotKeyOf`). */
export const isForOwnSnapshot = (child: { readonly entryKey?: string | undefined }): boolean =>
  child.entryKey?.endsWith(ownSnapshotKeyOf("")) === true;

/** The workflows a tree rooted at `root` holds: the root and every child below it, however deep. */
function treeOf(snapshot: ResumeSnapshot, root: string): ReadonlySet<string> {
  const seen = new Set<string>([root]);
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const flow = snapshot.workflows[next];
    if (flow === undefined) continue;
    for (const node of Object.values(flow.nodes)) {
      const child = node.child?.workflow;
      if (child === undefined || seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
    }
  }
  return seen;
}

/** Every launch of a child a snapshot's workflows can make, under every root whose tree holds the launching workflow. */
export function childEntriesOf(snapshot: ResumeSnapshot): readonly ChildEntry[] {
  const entries: ChildEntry[] = [];
  for (const root of Object.keys(snapshot.workflows))
    for (const parent of treeOf(snapshot, root)) {
      const flow = snapshot.workflows[parent];
      if (flow === undefined) continue;
      for (const [node, found] of Object.entries(flow.nodes))
        if (found.child !== undefined)
          entries.push({ root, parent, node, child: found.child.workflow });
    }
  return entries;
}

/** The points a queued child is continued from: the launching node of its parent and each start of the child. */
function pointsOf(old: ResumeSnapshot, entry: ChildEntry): readonly RestingPoint[] {
  const launching = { workflow: entry.parent, node: entry.node };
  const child = old.workflows[entry.child];
  // a child the old snapshot does not know has no start to read: its parent's node is all there is
  if (child === undefined) return [launching];
  return [launching, ...child.starts.map((node) => ({ workflow: entry.child, node }))];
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
