/**
 * #1401: the sealing saver, branch by branch: the words of its refusals, what counts as a sealed envelope, the length
 * a real one has at least, what a write leaves unsealed (nothing to seal) and what a read gives back when the store's
 * tuple has no metadata, no writes or no pending writes.
 */
import type { RunnableConfig } from "@langchain/core/runnables";
import { asFixture } from "../helpers/as-fixture.js";
import {
  BaseCheckpointSaver,
  emptyCheckpoint,
  MemorySaver,
  type CheckpointTuple,
} from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import {
  CheckpointUnsealError,
  SealingCheckpointSaver,
  UnsealReason,
} from "../../src/app/sealed-checkpointer.js";

const config: RunnableConfig = { configurable: { thread_id: "t", checkpoint_ns: "" } };
const META = { source: "loop", step: 1, parents: {} } as const;
const checkpointOf = (values: Record<string, unknown>) => ({
  ...emptyCheckpoint(),
  id: "c-1",
  channel_values: values,
  channel_versions: Object.fromEntries(Object.keys(values).map((channel) => [channel, 1])),
});

/** A store that gives back the tuple it was told to and keeps what it was given. */
class FakeStore extends BaseCheckpointSaver {
  tuple: CheckpointTuple | undefined;
  put_: unknown[] = [];
  getTuple(): Promise<CheckpointTuple | undefined> {
    return Promise.resolve(this.tuple);
  }
  async *list(): AsyncGenerator<CheckpointTuple> {
    if (this.tuple !== undefined) yield this.tuple;
    await Promise.resolve();
  }
  put(...args: unknown[]): Promise<RunnableConfig> {
    this.put_ = args;
    return Promise.resolve(config);
  }
  putWrites(): Promise<void> {
    return Promise.resolve();
  }
  deleteThread(): Promise<void> {
    return Promise.resolve();
  }
}

const sealing = (store: BaseCheckpointSaver) => new SealingCheckpointSaver(store, { key: "key-a" });
const failureOf = async (call: Promise<unknown>): Promise<CheckpointUnsealError> => {
  try {
    await call;
  } catch (error) {
    return error as CheckpointUnsealError;
  }
  throw new Error("it did not fail");
};
const storedWith = (value: unknown): FakeStore => {
  const store = new FakeStore();
  store.tuple = { config, checkpoint: checkpointOf({ v: value }), metadata: META };
  return store;
};

describe("#1401: the refusals", () => {
  it("each reason says it in the same words and names no value", async () => {
    const plain = await failureOf(sealing(storedWith("x")).getTuple(config));
    const malformed = await failureOf(
      sealing(storedWith({ "$agboss-sealed": 1, k: 0, d: "AA==" })).getTuple(config),
    );

    expect(plain.message).toBe(
      "a checkpoint value could not be unsealed (plain): the application's PII secret does not open it",
    );
    expect(malformed.message).toBe(
      "a checkpoint value could not be unsealed (malformed): the application's PII secret does not open it",
    );
    expect(plain.code).toBe("checkpoint.unseal-failed");
  });
});

describe("#1401: what is a sealed value", () => {
  it("a stored null or undefined is read as it is; a string, a number and an object without the marker are plain", async () => {
    for (const value of [null, undefined]) {
      const tuple = await sealing(storedWith(value)).getTuple(config);
      expect(tuple?.checkpoint.channel_values.v).toBe(value);
    }
    for (const value of ["text", 7, true, {}, { d: "AAAA" }, []])
      expect((await failureOf(sealing(storedWith(value)).getTuple(config))).reason).toBe(
        UnsealReason.Plain,
      );
  });

  it("an envelope with no data, or data that is no text, is malformed — never a crash", async () => {
    for (const d of [undefined, 7, null, {}])
      expect(
        (await failureOf(sealing(storedWith({ "$agboss-sealed": 1, k: 0, d })).getTuple(config)))
          .reason,
      ).toBe(UnsealReason.Malformed);
  });

  it("an envelope shorter than a nonce, a tag and one byte is malformed; one of that length is a key that does not open it", async () => {
    const of = (bytes: number) => ({
      "$agboss-sealed": 1,
      k: 0,
      d: Buffer.alloc(bytes, 1).toString("base64"),
    });

    expect((await failureOf(sealing(storedWith(of(28))).getTuple(config))).reason).toBe(
      UnsealReason.Malformed,
    );
    expect((await failureOf(sealing(storedWith(of(27))).getTuple(config))).reason).toBe(
      UnsealReason.Malformed,
    );
    expect((await failureOf(sealing(storedWith(of(29))).getTuple(config))).reason).toBe(
      UnsealReason.KeyLost,
    );
    expect((await failureOf(sealing(storedWith(of(100))).getTuple(config))).reason).toBe(
      UnsealReason.KeyLost,
    );
  });
});

describe("#1401: a write seals what there is and passes the rest as it is", () => {
  it("channels with no value and metadata with no writes are written as they are; the metadata's writes are sealed", async () => {
    const store = new FakeStore();
    const saver = sealing(store);

    await saver.put(
      config,
      checkpointOf({ none: null, gone: undefined, some: { a: 1 } }),
      META,
      {},
    );
    const [, checkpoint, metadata] = store.put_ as [
      unknown,
      { channel_values: Record<string, unknown> },
      unknown,
    ];

    expect(checkpoint.channel_values.none).toBeNull();
    expect(checkpoint.channel_values.gone).toBeUndefined();
    expect(checkpoint.channel_values.some).toMatchObject({ "$agboss-sealed": 1, k: 0 });
    expect(metadata).toBe(META);

    const nullWrites = { ...META, writes: null };
    await saver.put(config, checkpointOf({}), nullWrites, {});
    expect(store.put_[2]).toBe(nullWrites);

    const undefinedWrites = { ...META, writes: undefined };
    await saver.put(config, checkpointOf({}), undefinedWrites, {});
    expect(store.put_[2]).toBe(undefinedWrites);

    await saver.put(config, checkpointOf({}), { ...META, writes: { node: 1 } } as never, {});
    expect((store.put_[2] as { writes: unknown }).writes).toMatchObject({ "$agboss-sealed": 1 });
    expect(store.put_[2]).toMatchObject({ source: "loop", step: 1 });
  });
});

describe("#1401: a read gives back what the store's tuple has", () => {
  it("no metadata, metadata without writes, writes that are null and no pending writes: none is added", async () => {
    const store = new FakeStore();
    const saver = sealing(store);
    store.tuple = { config, checkpoint: checkpointOf({}) };

    const bare = await saver.getTuple(config);

    expect(bare).toBeDefined();
    expect("metadata" in (bare as object)).toBe(false);
    expect("pendingWrites" in (bare as object)).toBe(false);

    store.tuple = { config, checkpoint: checkpointOf({}), metadata: META };
    expect((await saver.getTuple(config))?.metadata).toBe(META);

    for (const writes of [null, undefined]) {
      const metadata = { ...META, writes };
      store.tuple = { config, checkpoint: checkpointOf({}), metadata: metadata };
      expect((await saver.getTuple(config))?.metadata).toBe(metadata);
    }
  });

  it("sealed writes and pending writes of a tuple open under their own channel; a pending write of no value stays none", async () => {
    const inner = new MemorySaver();
    const saver = sealing(inner);
    const stored = await saver.put(
      config,
      checkpointOf({ v: 1 }),
      { ...META, writes: { n: 5 } } as never,
      { v: 1 },
    );
    await saver.putWrites(
      stored,
      [
        ["v", { x: 1 }],
        ["w", null],
      ],
      "task-1",
    );

    const tuple = await saver.getTuple(stored);

    expect(asFixture<{ writes: unknown }>(tuple?.metadata).writes).toEqual({ n: 5 });
    expect(tuple?.pendingWrites?.map(([task, channel, value]) => [task, channel, value])).toEqual([
      ["task-1", "v", { x: 1 }],
      ["task-1", "w", null],
    ]);
    const listed = [];
    for await (const each of saver.list(config)) listed.push(each);
    expect(listed).toHaveLength(1);
  });
});

describe("#1401: where a value sits", () => {
  it("a thread and a namespace that are absent are the empty ones: a value sealed under a config with neither opens under one that names them empty", async () => {
    const store = new FakeStore();
    const saver = sealing(store);
    await saver.put({ configurable: {} }, checkpointOf({ v: { a: 1 } }), META, { v: 1 });
    const [, sealed] = store.put_ as [unknown, ReturnType<typeof checkpointOf>];
    const named: RunnableConfig = { configurable: { thread_id: "", checkpoint_ns: "" } };
    store.tuple = { config: named, checkpoint: sealed, metadata: META };

    expect((await saver.getTuple(named))?.checkpoint.channel_values.v).toEqual({ a: 1 });

    store.tuple = { config: { configurable: { thread_id: "other" } }, checkpoint: sealed };
    expect((await failureOf(saver.getTuple(named))).reason).toBe(UnsealReason.KeyLost);
  });
});
