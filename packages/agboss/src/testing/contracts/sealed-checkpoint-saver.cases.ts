import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import { expect } from "vitest";
import { CheckpointUnsealError, UnsealReason } from "../../app/sealed-checkpointer.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  at,
  CANARY,
  checkpointOf,
  expectSealedRawTuple,
  failureOf,
  isSealedEnvelope,
  listOf,
  META,
  metadataWithWrites,
  NEW_KEY,
  OLD_KEY,
  SEALED_VALUES,
  sealing,
  versionsOf,
  writesOf,
} from "./sealed-checkpoint-saver-data.js";

type Instances = ContractInstances<BaseCheckpointSaver>;

export const SEALED_CHECKPOINT_CASES: readonly ContractCase<BaseCheckpointSaver>[] = [
  {
    name: "round-trips sealed channel values, metadata writes, pending writes and list while the raw store holds only sealed envelopes and no canary",
    run: async ({ first, second }: Instances): Promise<void> => {
      const sealedFirst = sealing(first);
      const sealedSecond = sealing(second);
      const stored = await sealedFirst.put(
        at("sealed-thread"),
        checkpointOf("checkpoint-1", SEALED_VALUES),
        metadataWithWrites({ node: { email: CANARY } }),
        versionsOf(SEALED_VALUES),
      );
      await sealedFirst.putWrites(
        stored,
        [
          ["messages", { text: CANARY }],
          ["empty", null],
        ],
        "task-1",
      );

      const opened = await sealedSecond.getTuple(at("sealed-thread"));
      expect(opened?.checkpoint.channel_values).toEqual(SEALED_VALUES);
      expect(writesOf(opened?.metadata)).toEqual({ node: { email: CANARY } });
      expect(opened?.pendingWrites?.map(([, channel, value]) => [channel, value])).toEqual([
        ["messages", { text: CANARY }],
        ["empty", null],
      ]);
      const openedList = await listOf(sealedSecond, at("sealed-thread"));
      expect(openedList.map((each) => each.checkpoint.channel_values)).toEqual([SEALED_VALUES]);

      expectSealedRawTuple(await second.getTuple(at("sealed-thread")));
      const rawListed = await listOf(second, at("sealed-thread"));
      expect(rawListed).toHaveLength(1);
      expectSealedRawTuple(rawListed[0]);
    },
  },
  {
    name: "pending writes under sealing keep a regular write as first written and replace a special one, both sealed in the raw store",
    run: async ({ first, second }: Instances): Promise<void> => {
      const sealedFirst = sealing(first);
      const sealedSecond = sealing(second);
      const config = await sealedFirst.put(
        at("writes-thread"),
        checkpointOf("checkpoint-1", { messages: [] }),
        META,
        { messages: 1 },
      );

      await sealedFirst.putWrites(config, [["messages", `first:${CANARY}`]], "task-1");
      await sealedSecond.putWrites(config, [["messages", `again:${CANARY}`]], "task-1");
      await sealedFirst.putWrites(config, [["__error__", `boom:${CANARY}`]], "task-2");
      await sealedSecond.putWrites(config, [["__error__", `boom-again:${CANARY}`]], "task-2");

      const opened = await sealedSecond.getTuple(config);
      expect(opened?.pendingWrites).toEqual([
        ["task-1", "messages", `first:${CANARY}`],
        ["task-2", "__error__", `boom-again:${CANARY}`],
      ]);
      const raw = await second.getTuple(config);
      expect(JSON.stringify(raw?.pendingWrites)).not.toContain(CANARY);
      for (const [, channel, value] of raw?.pendingWrites ?? [])
        expect(isSealedEnvelope(value), `raw pending write ${channel}`).toBe(true);
    },
  },
  {
    name: "key rotation: previousKey opens ciphertext on the other instance, a lost key fails closed untouched, and the next write re-seals under the new key",
    run: async ({ first, second }: Instances): Promise<void> => {
      await sealing(first, { key: OLD_KEY }).put(
        at("rotation-thread"),
        checkpointOf("checkpoint-1", { v: CANARY }),
        META,
        { v: 1 },
      );
      const before = JSON.stringify(await second.getTuple(at("rotation-thread")));

      const rotated = sealing(second, { key: NEW_KEY, previousKey: OLD_KEY });
      expect((await rotated.getTuple(at("rotation-thread")))?.checkpoint.channel_values.v).toBe(
        CANARY,
      );

      const lost = await failureOf(
        sealing(second, { key: NEW_KEY }).getTuple(at("rotation-thread")),
      );
      expect(lost).toBeInstanceOf(CheckpointUnsealError);
      expect(lost).toMatchObject({
        code: "checkpoint.unseal-failed",
        reason: UnsealReason.KeyLost,
      });
      expect((lost as Error).message).not.toContain(CANARY);
      expect(JSON.stringify(await second.getTuple(at("rotation-thread")))).toBe(before);

      await rotated.put(
        at("rotation-thread"),
        checkpointOf("checkpoint-2", { v: CANARY }),
        { source: "loop", step: 2, parents: {} },
        { v: 2 },
      );
      expect(
        (await sealing(first, { key: NEW_KEY }).getTuple(at("rotation-thread")))?.checkpoint
          .channel_values.v,
      ).toBe(CANARY);
    },
  },
  {
    name: "unsealed, malformed, and relocated envelopes fail closed and leave the raw checkpoint untouched",
    run: async ({ first, second }: Instances): Promise<void> => {
      const sealedFirst = sealing(first);
      const sealedSecond = sealing(second);
      await first.put(at("plain"), checkpointOf("checkpoint-1", { v: CANARY }), META, { v: 1 });
      const plainBefore = JSON.stringify(await second.getTuple(at("plain")));
      await first.put(
        at("malformed"),
        checkpointOf("checkpoint-1", { v: { "$agboss-sealed": 1, k: 0, d: "AA==" } }),
        META,
        { v: 1 },
      );
      await sealedFirst.put(at("one"), checkpointOf("checkpoint-1", { v: CANARY }), META, { v: 1 });
      const sealedHere = (await first.getTuple(at("one")))?.checkpoint.channel_values.v;
      await first.put(at("two"), checkpointOf("checkpoint-1", { v: sealedHere }), META, { v: 1 });
      const movedNs = await first.put(
        at("one", "child"),
        checkpointOf("checkpoint-1", { v: sealedHere }),
        META,
        { v: 1 },
      );

      const reasons = [
        await failureOf(sealedSecond.getTuple(at("plain"))),
        await failureOf(sealedSecond.getTuple(at("malformed"))),
        await failureOf(sealedSecond.getTuple(at("two"))),
        await failureOf(sealedSecond.getTuple(movedNs)),
      ].map((error) => (error as CheckpointUnsealError).reason);

      expect(reasons).toEqual([
        UnsealReason.Plain,
        UnsealReason.Malformed,
        UnsealReason.KeyLost,
        UnsealReason.KeyLost,
      ]);
      expect(JSON.stringify(await second.getTuple(at("plain")))).toBe(plainBefore);
    },
  },
  {
    name: "deleteThread and getNextVersion pass through the sealing wrapper",
    run: async ({ first, second }: Instances): Promise<void> => {
      const sealedFirst = sealing(first);
      const sealedSecond = sealing(second);
      await sealedFirst.put(
        at("delete-thread"),
        checkpointOf("checkpoint-1", { v: CANARY }),
        META,
        { v: 1 },
      );

      expect(sealedFirst.getNextVersion(1)).toBe(first.getNextVersion(1));
      await sealedSecond.deleteThread("delete-thread");
      expect(await first.getTuple(at("delete-thread"))).toBeUndefined();
    },
  },
];
