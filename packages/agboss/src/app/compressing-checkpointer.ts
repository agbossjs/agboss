import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "../langchain-adapter/checkpoints.js";
import { withUsageRead } from "./restored-usage.js";
import type { PayloadCodec } from "../storage/payload-codec.js";
import { SealingCheckpointSaver } from "./sealed-checkpointer.js";

/** What LangGraph's checkpointer contract takes (its types are not all re-exported). */
type ListArguments = Parameters<BaseCheckpointSaver["list"]>;
type PutArguments = Parameters<BaseCheckpointSaver["put"]>;
type PutWritesArguments = Parameters<BaseCheckpointSaver["putWrites"]>;

/** What replaces a compressed value in the stored checkpoint: plain JSON, a text a JSON store keeps as it is. */
interface Compressed {
  readonly "$agboss-compressed": 1;
  /** The codec's envelope (`agboss:cmp:v1:…`) of the value's serialised bytes. */
  readonly d: string;
}

const isCompressed = (value: object): value is Compressed => "$agboss-compressed" in value;

/** A value of the application's own that carries the marker key: stored as an envelope too, so a read never mistakes it for one. */
const carriesMarker = (value: unknown): boolean =>
  // Stryker disable next-line ConditionalExpression: equivalent: only called on line 90 after null returned on line 88
  typeof value === "object" && value !== null && isCompressed(value);

/**
 * The application's checkpointer that compresses what a checkpoint holds (#1661), for a `@DatabaseStorage({ compression })`
 * with no `piiSecret` (with one, the sealing saver compresses before it seals): a channel value, a pending write and the
 * metadata's `writes` that reach the codec's `minBytes` and shrink are stored as one envelope, the rest as they were. A read
 * opens an envelope with any codec the application knows, and leaves a value that is none (a row of 0.1.3) alone. The live
 * channel values a node reads are whole: only what the store keeps is smaller.
 */
export class CompressingCheckpointSaver extends BaseCheckpointSaver {
  readonly #codec: PayloadCodec;

  constructor(
    readonly saver: BaseCheckpointSaver,
    codec: PayloadCodec,
  ) {
    super(saver.serde);
    this.#codec = codec;
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const tuple = await this.saver.getTuple(config);
    return tuple === undefined ? undefined : this.#opened(tuple);
  }

  async *list(...listArguments: ListArguments): AsyncGenerator<CheckpointTuple> {
    for await (const tuple of this.saver.list(...listArguments)) yield await this.#opened(tuple);
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: PutArguments[3],
  ): Promise<RunnableConfig> {
    const values: Record<string, unknown> = {};
    for (const [channel, value] of Object.entries(checkpoint.channel_values))
      values[channel] = await this.#compressed(value);
    const writes = (metadata as { writes?: unknown }).writes;
    const stored =
      writes === undefined ? metadata : { ...metadata, writes: await this.#compressed(writes) };
    return this.saver.put(config, { ...checkpoint, channel_values: values }, stored, newVersions);
  }

  async putWrites(...[config, writes, taskId, taskPath]: PutWritesArguments): Promise<void> {
    const stored: typeof writes = [];
    for (const [channel, value] of writes) stored.push([channel, await this.#compressed(value)]);
    return this.saver.putWrites(config, stored, taskId, taskPath);
  }

  deleteThread(threadId: string): Promise<void> {
    return this.saver.deleteThread(threadId);
  }

  override getNextVersion(current: number | undefined): number {
    return this.saver.getNextVersion(current);
  }

  /** `value` as the store keeps it: an envelope when it compresses, itself when not. */
  async #compressed(value: unknown): Promise<unknown> {
    if (value === undefined || value === null) return value;
    // nothing to compress and nothing to escape: the very value, with no serialisation spent on it
    const isMarked = carriesMarker(value);
    if (!isMarked && !this.#codec.isCompressing) return value;
    const [type, bytes] = await this.serde.dumpsTyped(value);
    const plain = Buffer.concat([Buffer.from(`${type}\n`), Buffer.from(bytes)]);
    const stored = Buffer.from(await this.#codec.encode(plain));
    // not compressed: the very value, as a store without compression keeps it — unless it would read as an envelope
    if (stored.equals(plain) && !isMarked) return value;
    // an uncompressed envelope is the serialised value itself: the codec's decode passes it through
    return { "$agboss-compressed": 1, d: stored.toString() } satisfies Compressed;
  }

  async #open(value: unknown): Promise<unknown> {
    if (typeof value !== "object" || value === null || !isCompressed(value)) return value;
    const plain = Buffer.from(await this.#codec.decode(Buffer.from(value.d)));
    const split = plain.indexOf(10);
    return this.serde.loadsTyped(plain.subarray(0, split).toString(), plain.subarray(split + 1));
  }

  async #opened(tuple: CheckpointTuple): Promise<CheckpointTuple> {
    const values: Record<string, unknown> = {};
    for (const [channel, value] of Object.entries(tuple.checkpoint.channel_values))
      values[channel] = await this.#open(value);
    const writes = (tuple.metadata as { writes?: unknown } | undefined)?.writes;
    const metadata =
      writes === undefined
        ? tuple.metadata
        : Object.assign({}, tuple.metadata, { writes: await this.#open(writes) });
    const pending = tuple.pendingWrites;
    const pendingWrites =
      pending === undefined
        ? undefined
        : await Promise.all(
            pending.map(
              async ([task, channel, value]) =>
                [task, channel, await this.#open(value)] as (typeof pending)[number],
            ),
          );
    // the ordering layer reads usage on what the store kept: read it again on the opened values (#817)
    return withUsageRead({
      ...tuple,
      checkpoint: { ...tuple.checkpoint, channel_values: values },
      ...(metadata === undefined ? {} : { metadata }),
      ...(pendingWrites === undefined ? {} : { pendingWrites }),
    });
  }
}

/** The saver a wrapper of the instance (sealing, compressing) was made over; any other saver is itself. */
export function unwrappedSaverOf<TSaver>(saver: TSaver): TSaver | BaseCheckpointSaver {
  if (saver instanceof SealingCheckpointSaver || saver instanceof CompressingCheckpointSaver)
    return unwrappedSaverOf(saver.saver);
  return saver;
}
