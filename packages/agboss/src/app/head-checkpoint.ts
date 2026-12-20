import { parseTraceparent } from "../tracing/w3c-trace-context.js";

/** A root thread's checkpoint config, as the head checkpoint is read with it. */
export interface RootThreadConfig {
  readonly configurable: { readonly thread_id: string; readonly tenant_id: string };
}

/** The part of a checkpoint tuple a takeover reads: the checkpoint's id. */
export interface HeadCheckpoint {
  readonly checkpoint: {
    readonly id: string;
    /** The tree's state channels as the checkpoint holds them (`lastPassTraceparent` among them, #1611). */
    readonly channel_values?: Readonly<Record<string, unknown>> | undefined;
  };
  /** The writes its tasks made, `[taskId, channel, value]` (#853: a task with one is not lost). */
  readonly pendingWrites?: readonly (readonly [string, string, unknown])[] | undefined;
}

/** What reads a root's head checkpoint: a `BaseCheckpointSaver`. */
export interface HeadCheckpointReader {
  getTuple(config: RootThreadConfig): Promise<HeadCheckpoint | undefined>;
}

/** Where a root's head checkpoint is read (`AppDeps.pause`); absent = not read. */
export interface RootCheckpoints {
  readonly checkpointer: HeadCheckpointReader;
}

export const headOf = (
  checkpoints: RootCheckpoints,
  tree: { readonly runId: string; readonly tenantId: string },
): Promise<HeadCheckpoint | undefined> =>
  checkpoints.checkpointer.getTuple({
    configurable: { thread_id: tree.runId, tenant_id: tree.tenantId },
  });

/** The lease a take got (#1611): its token and the one it took over from. */
export interface LeaseTaken {
  readonly token: number;
  readonly previousToken?: number | undefined;
}

/** The `traceparent` the head checkpoint's state holds (#1611) when it is a valid one. */
export const traceparentOfHead = (head: HeadCheckpoint | undefined): string | undefined =>
  parseTraceparent(head?.checkpoint.channel_values?.lastPassTraceparent)?.traceparent;
