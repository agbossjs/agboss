/**
 * #1689: what ends a root whose queued payload cannot be opened — a payload past the limit always; a codec with no decoder
 * only once the row has waited `unknownWait` (`queue.codec-unknown`); any other failure is not this function's.
 */
import { describe, expect, it } from "vitest";
import { QueueCodecUnknownError } from "../../src/app/queue-codec-unknown.js";
import { QueuePayloadUnreadableError } from "../../src/app/queue-payload-unreadable.js";
import { openedPayloadOf, unreadableFor } from "../../src/app/queued-unreadable.js";
import { shadowRunnerOf } from "../../src/application/shadow-runner.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";

const QUEUED = new Date("2026-01-05T09:00:00Z");
const row = { queuedAt: QUEUED } as QueuedRootExecution;
const unknown = new StoreError.UnknownCompressionCodec({ codec: "foreign-1" });

/** The deps of a worker at `waitedMs` after the row was queued, with a codec of its own wait or none. */
const depsAt = (waitedMs: number, wait?: number) =>
  ({
    steering: {
      clock: { now: () => new Date(QUEUED.getTime() + waitedMs) },
      ...(wait === undefined ? {} : { codec: new PayloadCodec(undefined, [], wait) }),
    },
  }) as never;

describe("#1689: unreadableFor", () => {
  it("a payload past the limit is its own error, whenever it is asked", () => {
    const tooLarge = new StoreError.PayloadTooLarge({ codec: "zstd", maxDecompressedBytes: 8 });

    expect(unreadableFor(depsAt(0, 5_000), row, tooLarge)).toBe(tooLarge);
    expect(unreadableFor(depsAt(0), row, tooLarge)).toBe(tooLarge);
  });

  it("an unknown codec within its wait is none (another worker may read it); at the wait and past it, queue.codec-unknown", () => {
    expect(unreadableFor(depsAt(4_999, 5_000), row, unknown)).toBeUndefined();

    const at = unreadableFor(depsAt(5_000, 5_000), row, unknown);
    const past = unreadableFor(depsAt(9_000, 5_000), row, unknown);

    expect(at).toBeInstanceOf(QueueCodecUnknownError);
    expect(at).toMatchObject({ codec: "foreign-1", waitedMs: 5_000, code: "queue.codec-unknown" });
    expect(past).toMatchObject({ waitedMs: 9_000 });
  });

  it("with no codec of its own the wait is the default, ten minutes", () => {
    expect(unreadableFor(depsAt(599_999), row, unknown)).toBeUndefined();
    expect(unreadableFor(depsAt(600_000), row, unknown)).toBeInstanceOf(QueueCodecUnknownError);
    // a codec that sets the wait overrides the default both ways
    expect(unreadableFor(depsAt(1_000, 500), row, unknown)).toBeInstanceOf(QueueCodecUnknownError);
    expect(unreadableFor(depsAt(700_000, 800_000), row, unknown)).toBeUndefined();
  });

  it("any other failure is rethrown", () => {
    const other = new Error("a store failed");

    expect(() => unreadableFor(depsAt(0, 5_000), row, other)).toThrow(other);
  });
});

describe("#1609: openedPayloadOf", () => {
  const plain = JSON.stringify({ input: { a: 1 }, contexts: {} });
  const rowOf = (payload: string | null) => ({ ...row, payload }) as QueuedRootExecution;

  it("a payload that opens is opened, however long its row has waited", async () => {
    expect(await openedPayloadOf(depsAt(9_000, 5_000), rowOf(plain))).toMatchObject({
      input: { a: 1 },
    });
  });

  it.each([
    ["one that is no envelope", "%%%"],
    ["none at all", null],
  ])("%s is left to another worker within its wait, and an error at it", async (_name, payload) => {
    expect(await openedPayloadOf(depsAt(4_999, 5_000), rowOf(payload))).toBeUndefined();

    const over = await openedPayloadOf(depsAt(5_000, 5_000), rowOf(payload));

    expect(over).toBeInstanceOf(QueuePayloadUnreadableError);
    expect(over).toMatchObject({ waitedMs: 5_000 });
  });
});

describe("#1609: a queued shadow whose payload does not open", () => {
  it.each([null, "%%%"])(
    "payload %s: left within the wait, ended failed at it",
    async (payload) => {
      const run = shadowRunnerOf({} as never);
      const shadow = { ...row, payload, isShadowDryRun: true } as QueuedRootExecution;
      const at = (waitedMs: number) => run(shadow, { deps: depsAt(waitedMs, 5_000) } as never);

      expect(await at(4_999)).toEqual({ kind: "unreadable" });
      expect(await at(5_000)).toEqual({ kind: "ended", status: "failed" });
    },
  );
});

describe("#1609: QueuePayloadUnreadableError", () => {
  it("its code, its name, its fact and its words", () => {
    const error = new QueuePayloadUnreadableError({ waitedMs: 12_600 });

    expect(QueuePayloadUnreadableError.code).toBe("queue.payload-unreadable");
    expect(error.code).toBe("queue.payload-unreadable");
    expect(error.name).toBe("QueuePayloadUnreadableError");
    expect(error.waitedMs).toBe(12_600);
    expect(error.message).toBe(
      "queue.payload-unreadable: no worker of this application could open a queued root's payload in 13 s — it was sealed under another piiSecret, queued before there was one, or damaged",
    );
  });
});

describe("#1689: QueueCodecUnknownError", () => {
  it("its code, its name, its facts and its words (the codec, the wait in seconds, where to list a decoder)", () => {
    const error = new QueueCodecUnknownError({ codec: "foreign-1", waitedMs: 12_600 });

    expect(QueueCodecUnknownError.code).toBe("queue.codec-unknown");
    expect(error.code).toBe("queue.codec-unknown");
    expect(error.name).toBe("QueueCodecUnknownError");
    expect(error.codec).toBe("foreign-1");
    expect(error.waitedMs).toBe(12_600);
    expect(error.message).toBe(
      'queue.codec-unknown: a queued root\'s payload names the compression codec "foreign-1", which no worker of this application could read in 13 s — list it in @DatabaseStorage({ additionalDecoders })',
    );
  });
});
