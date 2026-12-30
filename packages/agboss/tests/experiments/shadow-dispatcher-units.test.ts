/** #1665 (ADR-0048): a live root mirrored into a shadow's row, holding a slot from there on, with nothing of a failure reaching it. */
import { describe, expect, it, vi } from "vitest";
import { openedQueuedPayload } from "../../src/app/root-queue-payload.js";
import type { MirroredRoot } from "../../src/app/root-routing.js";
import {
  shadowDispatcherOf,
  shadowSlotsKeyOf,
  type ShadowDispatcherParts,
} from "../../src/application/shadow-dispatcher.js";
import { asFixture } from "../helpers/as-fixture.js";

const SLOT = { key: "slots", slotId: "1", holderInstanceId: "i", expiresAt: new Date(9) };
const NOW = new Date(5);
const SITE = {
  ...{ tenantId: "acme", threadId: "t", ownerId: "o", workflow: "orders", start: "begin" },
};
const ROW = {
  ...{ ...SITE, executionId: "live-1", tenantWeight: 3 },
  ...{ buildId: "b-1", snapshotHash: "hash", buildSequence: 7 },
};
const TO = {
  ...{ experimentId: "e", variantId: "v", profile: "fast", buildId: "b-2" },
  ...{ maxConcurrentShadows: 2, shadowQueueTtl: 60 },
};

const rootOf = () =>
  asFixture<MirroredRoot>({
    row: ROW,
    payload: { input: { text: "hi" }, contexts: { tenant: { id: "acme" } } },
  });

function rig(more: object = {}) {
  const calls = {
    mirrors: vi.fn(() => Promise.resolve([TO])),
    acquire: vi.fn(() => Promise.resolve<object | undefined>(SLOT)),
    release: vi.fn(() => Promise.resolve()),
    enqueue: vi.fn((_row: { readonly payload: string }) => Promise.resolve({ kind: "enqueued" })),
    notifyWorkAvailable: vi.fn(() => Promise.resolve()),
    warn: vi.fn(),
    onDropped: vi.fn(),
    ...more,
  };
  const dispatcher = shadowDispatcherOf(
    asFixture<ShadowDispatcherParts>({
      router: { mirrors: calls.mirrors },
      infrastructure: {
        rootQueue: { enqueue: calls.enqueue, notifyWorkAvailable: calls.notifyWorkAvailable },
        rateLimits: { acquire: calls.acquire, release: calls.release },
        clock: { now: () => NOW },
        idGenerator: { newExecutionId: () => "shadow-1" },
      },
      log: { warn: calls.warn },
      onDropped: calls.onDropped,
    }),
  );
  return { ...calls, dispatcher };
}

describe("a mirrored root", () => {
  it("is a root of its own in the queue, with its source and the slot it holds", async () => {
    const one = rig();
    one.dispatcher.mirrored(rootOf());
    await one.dispatcher.settled();

    expect(shadowSlotsKeyOf("e")).toBe("shadow-experiment:e");
    expect(one.acquire).toHaveBeenCalledExactlyOnceWith("shadow-experiment:e", 2, 60);
    const [row] = one.enqueue.mock.calls[0] ?? [];
    const { payload, ...kept } = row ?? { payload: "{}" };
    expect(kept).toEqual({
      ...{ ...ROW, executionId: "shadow-1", sourceExecutionId: "live-1", isShadowDryRun: true },
      ...{ experimentId: "e", variantId: "v", targetProfile: "fast", targetBuildId: "b-2" },
      ...{ status: "queued", queuedAt: NOW, payloadCodec: undefined },
    });
    expect(JSON.parse(payload)).toEqual({
      input: { text: "hi" },
      contexts: { tenant: { id: "acme" } },
      shadow: {
        slot: { ...SLOT, expiresAt: SLOT.expiresAt.toISOString() },
        sourceExecutionId: "live-1",
      },
    });
    expect(one.notifyWorkAvailable).toHaveBeenCalledOnce();
    expect(one.release).not.toHaveBeenCalled();
  });

  it("is bound to its own row by the seal of the application", async () => {
    const seal = { key: "a secret of thirty-two characters" };
    const one = rig();
    one.dispatcher.mirrored({ ...rootOf(), seal: seal });
    await one.dispatcher.settled();
    const text = one.enqueue.mock.calls[0]?.[0].payload ?? "";
    const opened = (executionId: string) =>
      openedQueuedPayload(seal, { ...SITE, executionId }, text);
    expect(await opened("shadow-1")).toMatchObject({ input: { text: "hi" } });
    expect(await opened("live-1")).toBeUndefined();
  });

  it("is dropped, and counted, when the experiment has as many shadows as it may", async () => {
    const one = rig({ acquire: vi.fn(() => Promise.resolve(undefined)) });
    one.dispatcher.mirrored(rootOf());
    await one.dispatcher.settled();
    expect(one.onDropped.mock.calls).toEqual([["max_concurrent"]]);
    expect(one.enqueue).not.toHaveBeenCalled();
  });

  it("gives its slot back when its row is refused, and wakes nobody", async () => {
    const one = rig({ enqueue: vi.fn(() => Promise.resolve({ kind: "refused" })) });
    one.dispatcher.mirrored(rootOf());
    await one.dispatcher.settled();
    expect(one.release).toHaveBeenCalledExactlyOnceWith(SLOT);
    expect(one.notifyWorkAvailable).not.toHaveBeenCalled();
    expect(one.warn).not.toHaveBeenCalled();
  });

  it("gives its slot back when it cannot be queued, and only the log is told", async () => {
    const one = rig({ enqueue: vi.fn(() => Promise.reject(new Error("the store is down"))) });
    one.dispatcher.mirrored(rootOf());
    await one.dispatcher.settled();
    expect(one.release).toHaveBeenCalledExactlyOnceWith(SLOT);
    expect(one.warn.mock.calls).toEqual([
      [
        "experiment.not-mirrored",
        "root live-1 could not be mirrored: Error: the store is down",
        { executionId: "live-1", tenantId: "acme" },
      ],
    ]);
  });

  it("is waited for by the stop, and nothing is kept of it once it is over", async () => {
    let queue: (outcome: { kind: string }) => void = () => undefined;
    const enqueue = vi.fn(() => new Promise<{ kind: string }>((resolve) => (queue = resolve)));
    const one = rig({ enqueue });
    one.dispatcher.mirrored(rootOf());
    let isSettled = false;
    const settled = one.dispatcher.settled().then(() => (isSettled = true));
    await vi.waitFor(() => {
      expect(enqueue).toHaveBeenCalledOnce();
    });
    expect(isSettled).toBe(false);
    queue({ kind: "enqueued" });
    await settled;

    const all = vi.spyOn(Promise, "all");
    await one.dispatcher.settled();
    const waitedFor = all.mock.calls.map(([begun]) => [...begun]);
    all.mockRestore();
    expect(waitedFor).toEqual([[]]);
  });
});
