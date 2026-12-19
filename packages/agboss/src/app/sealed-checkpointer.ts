import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "../langchain-adapter/checkpoints.js";
import { AGBossError, type AGBossErrorOptions } from "../core/errors.js";
import { withUsageRead } from "./restored-usage.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import { PayloadCodec } from "../storage/payload-codec.js";

/** What LangGraph's checkpointer contract takes (its types are not all re-exported). */
type ListArguments = Parameters<BaseCheckpointSaver["list"]>;
type PutArguments = Parameters<BaseCheckpointSaver["put"]>;
type PutWritesArguments = Parameters<BaseCheckpointSaver["putWrites"]>;

/** Why a stored value could not be unsealed: never the value, never the key. */
export enum UnsealReason {
  /** The value is not sealed at all: it was not written by this version's sealing saver. */
  Plain = "plain",
  /** Neither the application's PII secret nor `previousPiiSecret` opens it: the key is lost or rotated out. */
  KeyLost = "key-lost",
  /** The envelope is not one this version wrote. */
  Malformed = "malformed",
}

/** What a `CheckpointUnsealError` is made from: why, and the cause when there is one. */
export interface CheckpointUnsealErrorOptions extends AGBossErrorOptions {
  readonly reason: UnsealReason;
}

/**
 * A checkpoint value could not be unsealed (#1401): the `piiSecret` it was sealed under is missing or
 * rotated out, or the value was never sealed. The resume fails closed — the checkpoint is not touched, its
 * tree is not forgotten (#1458 holds the execution so an operator can restore `previousPiiSecret`); never
 * the corrupt-record refusal of a store (`store.unreadable-record`), which is a damaged row.
 */
export class CheckpointUnsealError extends AGBossError {
  /** The class's code (the literal is on the instance, so `switch (error.code)` narrows). */
  static override readonly code: string = "checkpoint.unseal-failed";
  /** `"checkpoint.unseal-failed"`. */
  declare readonly code: "checkpoint.unseal-failed";
  /** Why: no key opens it, it was never sealed, or its envelope is not this version's. */
  readonly reason: UnsealReason;

  constructor(options: CheckpointUnsealErrorOptions) {
    const { reason, ...rest } = options;
    super(
      `a checkpoint value could not be unsealed (${reason}): the application's PII secret does not open it`,
      rest,
    );
    this.reason = reason;
  }
}

/** The keys a checkpoint is sealed with: the current one, and the one it rotates from. */
export interface SealKeys {
  readonly key: string;
  readonly previousKey?: string | undefined;
}

/** What replaces a sealed value in the stored checkpoint. */
interface Sealed {
  readonly "$agboss-sealed": 1;
  /** `0` the current key, `1` the previous one. */
  readonly k: 0 | 1;
  /** `iv (12) | ciphertext | tag (16)`, base64. */
  readonly d: string;
}

/** A stored value that is an envelope; never `null` (a stored `null` is read as it is, before this). */
const isSealed = (value: object): value is Sealed => "$agboss-sealed" in value;

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Where a value sits: it is bound to its thread, namespace and channel, so a sealed value moved elsewhere does not open. */
const aadOf = (config: RunnableConfig, channel: string): Buffer => {
  const configurable = (config.configurable ?? {}) as Record<string, string | undefined>;
  const { thread_id: thread = "", checkpoint_ns: namespace = "" } = configurable;
  return Buffer.from(`${thread}\u0000${namespace}\u0000${channel}`);
};

/**
 * The application's checkpointer that seals what a checkpoint holds (#1401): every channel value, every
 * pending write and the metadata's `writes` are authenticated-encrypted (AES-256-GCM, a key derived from
 * `piiSecret`) before they reach the store, and opened on the way back — over any `BaseCheckpointSaver`, so a
 * store keeps only ciphertext and never needs to know. A write is always under the current key (a rotation
 * re-seals on the next write); a read tries the current key, then `previousPiiSecret`, and a value neither
 * opens — or one that was never sealed — is a `CheckpointUnsealError`, the checkpoint untouched.
 */
export class SealingCheckpointSaver extends BaseCheckpointSaver {
  /** The key a write seals under. */
  readonly #current: Buffer;
  /** The key a read tries after it: the previous one when the application is rotating. */
  readonly #previous: readonly Buffer[];

  /** What a value is compressed with before it is sealed, and read back with (#1661): none, and every built-in codec to read. */
  readonly #codec: PayloadCodec;

  constructor(
    readonly saver: BaseCheckpointSaver,
    keys: SealKeys,
    codec: PayloadCodec = new PayloadCodec(),
  ) {
    super(saver.serde);
    this.#codec = codec;
    this.#current = purposeKeyOf(keys.key, PiiKeyPurpose.CheckpointSeal);
    // Stryker disable next-line ArrayDeclaration: a non-key entry fails to open a value as a wrong key does — a lost key either way
    const previous: Buffer[] = [];
    if (keys.previousKey !== undefined)
      previous.push(purposeKeyOf(keys.previousKey, PiiKeyPurpose.CheckpointSeal));
    this.#previous = previous;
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
      values[channel] = await this.#sealed(config, channel, value);
    const writes = (metadata as { writes?: unknown }).writes;
    const sealedMetadata =
      writes === undefined || writes === null
        ? metadata
        : { ...metadata, writes: await this.#sealed(config, "@metadata.writes", writes) };
    return this.saver.put(
      config,
      { ...checkpoint, channel_values: values },
      sealedMetadata,
      newVersions,
    );
  }

  async putWrites(...[config, writes, taskId, taskPath]: PutWritesArguments): Promise<void> {
    const sealed: typeof writes = [];
    for (const [channel, value] of writes)
      sealed.push([channel, await this.#sealed(config, channel, value)]);
    return this.saver.putWrites(config, sealed, taskId, taskPath);
  }

  deleteThread(threadId: string): Promise<void> {
    return this.saver.deleteThread(threadId);
  }

  override getNextVersion(current: number | undefined): number {
    return this.saver.getNextVersion(current);
  }

  /** `value` sealed under the current key: its serialized form (the saver's serde) is what is encrypted. */
  async #sealed(config: RunnableConfig, channel: string, value: unknown): Promise<unknown> {
    if (value === undefined || value === null) return value;
    const [type, bytes] = await this.serde.dumpsTyped(value);
    // compress, then encrypt: ciphertext does not compress (#1661)
    const plain = Buffer.from(
      await this.#codec.encode(Buffer.concat([Buffer.from(`${type}\n`), Buffer.from(bytes)]), {
        isBinary: true,
      }),
    );
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#current, iv);
    cipher.setAAD(aadOf(config, channel));
    const sealed = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return { "$agboss-sealed": 1, k: 0, d: sealed.toString("base64") } satisfies Sealed;
  }

  /** `stored` opened: the current key, then the previous one; never a value in the error. */
  async #open(config: RunnableConfig, channel: string, stored: unknown): Promise<unknown> {
    if (stored === undefined || stored === null) return stored;
    if (typeof stored !== "object" || !isSealed(stored))
      throw new CheckpointUnsealError({ reason: UnsealReason.Plain });
    const raw = typeof stored.d === "string" ? Buffer.from(stored.d, "base64") : Buffer.alloc(0);
    if (raw.length < IV_BYTES + TAG_BYTES + 1)
      throw new CheckpointUnsealError({ reason: UnsealReason.Malformed });
    const plain = Buffer.from(
      await this.#codec.decode(this.#decrypted(raw, aadOf(config, channel))),
    );
    const split = plain.indexOf(10);
    const type = plain.subarray(0, split).toString();
    return this.serde.loadsTyped(type, plain.subarray(split + 1));
  }

  #decrypted(raw: Buffer, aad: Buffer): Buffer {
    for (const key of [this.#current, ...this.#previous]) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        return Buffer.concat([
          decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
          decipher.final(),
        ]);
      } catch {
        // the other key, if any: a value is never in the error
      }
    }
    throw new CheckpointUnsealError({ reason: UnsealReason.KeyLost });
  }

  async #opened(tuple: CheckpointTuple): Promise<CheckpointTuple> {
    const { config } = tuple;
    const values: Record<string, unknown> = {};
    for (const [channel, value] of Object.entries(tuple.checkpoint.channel_values))
      values[channel] = await this.#open(config, channel, value);
    const writes = (tuple.metadata as { writes?: unknown } | undefined)?.writes;
    const metadata =
      writes === undefined || writes === null
        ? tuple.metadata
        : Object.assign({}, tuple.metadata, {
            writes: await this.#open(config, "@metadata.writes", writes),
          });
    const pending = tuple.pendingWrites;
    const pendingWrites =
      pending === undefined
        ? undefined
        : await Promise.all(
            pending.map(
              async ([task, channel, value]) =>
                [
                  task,
                  channel,
                  await this.#open(config, channel, value),
                ] as (typeof pending)[number],
            ),
          );
    // the ordering layer reads usage on sealed bytes (a no-op): read it again, on what was unsealed (#817)
    return withUsageRead({
      ...tuple,
      checkpoint: { ...tuple.checkpoint, channel_values: values },
      ...(metadata === undefined ? {} : { metadata }),
      ...(pendingWrites === undefined ? {} : { pendingWrites }),
    });
  }
}
