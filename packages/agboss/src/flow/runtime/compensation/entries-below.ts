import type { CompensationEntry, EntryLaunch } from "../../compensation.js";
import type { ChildIdentityRecord } from "../child-records.js";
import type { CheckpointEntries } from "./checkpoint-entries.js";
import { launchingNodeOf } from "./launching-step.js";

/**
 * The executions below a child, as its undo covers them when nobody runs them any more (#1850): the child's worker is gone or
 * has ended, or the instance that was undoing it was lost. While a child runs in this process each child of it undoes its own;
 * a child found with its undo under way takes no step, so none of the ones it had launched is entered again, and a payment
 * one of them had made would be left without a word.
 */

/** How an execution is reached from the child: the nodes of the child workflows down to it, and the steps that launched them. */
interface WayDown {
  readonly childPath: readonly string[];
  readonly launchedBy: readonly EntryLaunch[];
}

/** What the child and the executions below it left in the checkpoint. */
export interface EntriesBelow {
  readonly entries: readonly CompensationEntry[];
  /** Whether an entry is one the undo covers. */
  readonly covers: (entry: CompensationEntry) => boolean;
  /** Whether an execution is the child or below it. */
  readonly has: (executionId: string) => boolean;
  /** The entry as its undo's place is found: from the child down to the execution that opened it. */
  readonly placed: (entry: CompensationEntry) => CompensationEntry;
}

/** The step that launched the child an entry list is of. */
function launchOf(child: ChildIdentityRecord, namespace: string, parentId: string): EntryLaunch {
  const launch = child.launchedBy ?? { nodeId: launchingNodeOf(namespace), visitNumber: 1 };
  const itemIndex = child.itemIndex;
  return {
    ...{ executionId: parentId, nodeId: launch.nodeId, visitNumber: launch.visitNumber },
    ...(itemIndex === undefined ? {} : { itemIndex }),
  };
}

/** The child `executionId` and what was launched below it, of the executions `found` in the tree's checkpoint. */
export function entriesBelow(
  found: readonly CheckpointEntries[],
  executionId: string,
): EntriesBelow {
  const ways = new Map<string, WayDown>([[executionId, { childPath: [], launchedBy: [] }]]);
  const reached: CheckpointEntries[] = found.filter((each) => each.executionId === executionId);
  // a parent's namespace is the start of its child's: the shorter ones first
  const byDepth = [...found].sort((one, other) => one.namespace.length - other.namespace.length);
  for (const each of byDepth) {
    if (each.child === undefined) continue;
    const parentId = each.child.parentExecutionId;
    const above = ways.get(parentId);
    if (above === undefined || ways.has(each.executionId)) continue;
    ways.set(each.executionId, {
      childPath: [...above.childPath, launchingNodeOf(each.namespace)],
      launchedBy: [...above.launchedBy, launchOf(each.child, each.namespace, parentId)],
    });
    reached.push(each);
  }
  const has = (id: string): boolean => ways.has(id);
  return {
    entries: reached.flatMap((each) => each.entries),
    covers: (entry) => has(entry.executionId),
    has,
    placed: (entry) => {
      const way = ways.get(entry.executionId);
      return way === undefined || way.childPath.length === 0 ? entry : { ...entry, ...way };
    },
  };
}
