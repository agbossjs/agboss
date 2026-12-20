import type {
  ExecutionStreamAppendOptions,
  ExecutionStreamTreeKey,
  SequencedExecutionEvent,
} from "../../infrastructure/execution-stream.repository.js";

/** The execution stream contract's data (#1613): a tree, events and the options its cases append with. */

/** The tree the cases write: a root of the default tenant, in a thread of an owner. */
export const TREE: ExecutionStreamTreeKey = {
  tenantId: "default",
  rootExecutionId: "root-1",
  threadId: "thread-1",
  ownerId: "owner-1",
};

/** A tree of another root, and one of another tenant, in the same thread. */
export const OTHER_ROOT: ExecutionStreamTreeKey = { ...TREE, rootExecutionId: "root-2" };
export const OTHER_TENANT: ExecutionStreamTreeKey = { ...TREE, tenantId: "acme" };

/** What a store is asked for of a tree: its key. */
export const keyOf = ({
  tenantId,
  rootExecutionId,
}: ExecutionStreamTreeKey): { readonly tenantId: string; readonly rootExecutionId: string } => ({
  tenantId,
  rootExecutionId,
});

/** An event of a tree, without the sequence the store gives it. */
export type NewEvent = Omit<SequencedExecutionEvent, "sequence">;

/** A text delta `text` of `tree`'s root execution, at the `at` of its position (so a read shows the order). */
export const delta = (tree: ExecutionStreamTreeKey, text: string, at = 0): NewEvent => ({
  at: new Date(Date.UTC(2026, 11, 1, 9, 0, at)).toISOString(),
  tenantId: tree.tenantId,
  rootExecutionId: tree.rootExecutionId,
  executionId: tree.rootExecutionId,
  workflow: "desk-workflow",
  event: {
    kind: "text-delta",
    step: { agent: "desk-agent", visit: 1, branch: "b", attempt: 1 },
    delta: text,
  },
});

/** `count` deltas of `tree` named `<prefix>1 …`, in order. */
export const deltas = (tree: ExecutionStreamTreeKey, count: number, prefix = "d"): NewEvent[] =>
  Array.from({ length: count }, (_, at) => delta(tree, `${prefix}${String(at + 1)}`, at));

/** What a delta says, of a read event. */
export const textOf = (event: SequencedExecutionEvent): string =>
  event.event.kind === "text-delta" ? event.event.delta : event.event.kind;

/** The options of a batch: the cap, and nothing else unless given. */
export const capped = (
  max: number,
  rest: Omit<ExecutionStreamAppendOptions, "maxEventsPerTree"> = {},
): ExecutionStreamAppendOptions => ({ maxEventsPerTree: max, ...rest });

/** A generous cap: no case trims unless it says so. */
export const ROOMY = capped(1000);

/** A text delta of an erasure plan's subject's tree, `text` its words. */
export const streamDelta = (
  subject: { readonly tenantId: string; readonly rootExecutionId: string },
  text: string,
): NewEvent => delta({ ...TREE, ...subject }, text);
