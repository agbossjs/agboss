/**
 * Review 0.1.4 A2/A3: a checkpoint written with compression on is read whole once compression is turned off (an
 * application with no `piiSecret` has no sealing saver to open it), and a state value that carries the envelope's own
 * marker key round-trips as the value it is.
 */
import { describe, expect, it } from "vitest";
import {
  emptyCheckpoint,
  MemorySaver,
  type RunnableConfig,
} from "../../src/langchain-adapter/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { sealedInfrastructureOf } from "../../src/application/sealed-infrastructure.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { bytes } from "../../src/units/index.js";

const thread: RunnableConfig = { configurable: { thread_id: "t", checkpoint_ns: "" } };
const meta = { source: "loop", step: 1, parents: {} } as const;
const key = { key: "k", isInstanceKey: false };
const assembledMeta = (database: Record<string, unknown>) =>
  ({ storage: { database: { meta: database } } }) as never;
const checkpointOf = (values: Record<string, unknown>) => ({
  ...emptyCheckpoint(),
  id: "c-1",
  channel_values: values,
  channel_versions: Object.fromEntries(Object.keys(values).map((channel) => [channel, 1])),
});
const infrastructure = () => asFixture<Infrastructure>({ checkpointer: new MemorySaver() });
const gzip = Compression.gzip({ minBytes: bytes(1) });
const MARKED = { "$agboss-compressed": 1, d: "not an envelope" };

describe("review 0.1.4 A2: compression turned off", () => {
  it("a checkpoint compressed before is read whole, its pending writes and metadata's writes too", async () => {
    const base = infrastructure();
    const state = { text: "0123456789 abcdefghij ".repeat(200), n: 7 };
    const on = sealedInfrastructureOf(base, key, assembledMeta({ compression: gzip }));
    const stored = await on.checkpointer.put(
      thread,
      checkpointOf({ state }),
      { ...meta, writes: { node: state } } as never,
      { state: 1 },
    );
    await on.checkpointer.putWrites(stored, [["state", state]], "task-1");

    const off = sealedInfrastructureOf(base, key, assembledMeta({}));
    const tuple = await off.checkpointer.getTuple(thread);

    expect(tuple?.checkpoint.channel_values.state).toStrictEqual(state);
    expect((tuple?.metadata as { writes?: unknown }).writes).toStrictEqual({ node: state });
    expect(tuple?.pendingWrites?.[0]?.[2]).toStrictEqual(state);
  });

  it("with no database named at all, the checkpointer still opens what was compressed", async () => {
    const base = infrastructure();
    const state = { text: "0123456789 abcdefghij ".repeat(200) };
    const on = sealedInfrastructureOf(base, key, assembledMeta({ compression: gzip }));
    await on.checkpointer.put(thread, checkpointOf({ state }), meta, { state: 1 });

    const off = sealedInfrastructureOf(base, key, { storage: undefined } as never);

    expect(
      (await off.checkpointer.getTuple(thread))?.checkpoint.channel_values.state,
    ).toStrictEqual(state);
  });
});

describe("review 0.1.4 A2: compression turned off writes nothing it must serialise", () => {
  it("a plain value reaches the store whole, and the codec says it does not compress", async () => {
    const base = infrastructure();
    const off = sealedInfrastructureOf(base, key, assembledMeta({}));
    const state = { text: "0123456789 abcdefghij ".repeat(200) };

    await off.checkpointer.put(thread, checkpointOf({ state }), meta, { state: 1 });

    expect(
      (await base.checkpointer.getTuple(thread))?.checkpoint.channel_values.state,
    ).toStrictEqual(state);
    expect(off.payloadCodec?.isCompressing).toBe(false);
    expect(
      sealedInfrastructureOf(base, key, assembledMeta({ compression: gzip })).payloadCodec
        ?.isCompressing,
    ).toBe(true);
  });
});

describe("review 0.1.4 A3: a value that carries the marker key", () => {
  it.each([
    ["compression off", {}],
    ["compression on", { compression: gzip }],
  ])("%s: it round-trips as the value it is", async (_, database) => {
    const base = infrastructure();
    const app = sealedInfrastructureOf(base, key, assembledMeta(database));
    const stored = await app.checkpointer.put(thread, checkpointOf({ state: MARKED }), meta, {
      state: 1,
    });
    await app.checkpointer.putWrites(stored, [["state", MARKED]], "task-1");

    const tuple = await app.checkpointer.getTuple(thread);

    expect(tuple?.checkpoint.channel_values.state).toStrictEqual(MARKED);
    expect(tuple?.pendingWrites?.[0]?.[2]).toStrictEqual(MARKED);
  });
});
