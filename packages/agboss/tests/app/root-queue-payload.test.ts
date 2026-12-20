/**
 * #1614: a queued root's payload — the `{ input, contexts }` envelope — sealed under `PiiKeyPurpose.RootQueueSeal` with the
 * AAD `${tenantId}:${executionId}`: it round-trips, opens under the previous key of a rotation, is refused moved to another
 * row, and its parser keeps a field a later build adds (`traceparent`, #1611).
 */
import { describe, expect, it } from "vitest";
import { openedQueuedPayload, queuedPayloadOf } from "../../src/app/root-queue-payload.js";

const SITE = {
  tenantId: "t-1",
  executionId: "e-1",
  ownerId: "o-1",
  threadId: "th-1",
  workflow: "wf",
  start: "Start",
};
const PAYLOAD = {
  input: { note: "alice@example.com" },
  contexts: { tenant: { tenantId: "t-1", weight: 1 }, execution: {} },
};

describe("#1614: the sealed root-queue payload", () => {
  it("AC2: round-trips under a key, and the stored text holds no plain value", () => {
    const stored = queuedPayloadOf({ key: "k1" }, SITE, PAYLOAD);

    expect(stored).not.toContain("alice");
    expect(openedQueuedPayload({ key: "k1" }, SITE, stored)).toEqual(PAYLOAD);
  });

  it("AC2: is plain JSON without a key, and a plain row is refused once keys are configured (no downgrade)", () => {
    const stored = queuedPayloadOf(undefined, SITE, PAYLOAD);

    expect(JSON.parse(stored)).toEqual(PAYLOAD);
    expect(openedQueuedPayload(undefined, SITE, stored)).toEqual(PAYLOAD);
    expect(openedQueuedPayload({ key: "k1" }, SITE, stored)).toBeUndefined();
  });

  it("AC2: security: a sealed payload copied onto a row of another owner, thread, workflow or start is refused", () => {
    const stored = queuedPayloadOf({ key: "k1" }, SITE, PAYLOAD);

    for (const other of [
      { ownerId: "o-2" },
      { ownerId: undefined },
      { threadId: "th-2" },
      { workflow: "other" },
      { start: "Other" },
    ])
      expect(openedQueuedPayload({ key: "k1" }, { ...SITE, ...other }, stored)).toBeUndefined();
    expect(openedQueuedPayload({ key: "k1" }, SITE, stored)).toEqual(PAYLOAD);
  });

  it("AC2: is refused for another execution or tenant (the AAD), another key, a sealed text with no key, or damage", () => {
    const stored = queuedPayloadOf({ key: "k1" }, SITE, PAYLOAD);

    expect(
      openedQueuedPayload({ key: "k1" }, { ...SITE, executionId: "e-2" }, stored),
    ).toBeUndefined();
    expect(
      openedQueuedPayload({ key: "k1" }, { ...SITE, tenantId: "t-2" }, stored),
    ).toBeUndefined();
    expect(openedQueuedPayload({ key: "k2" }, SITE, stored)).toBeUndefined();
    expect(openedQueuedPayload(undefined, SITE, stored)).toBeUndefined();
    expect(openedQueuedPayload({ key: "k1" }, SITE, `${stored.slice(0, -4)}AAAA`)).toBeUndefined();
    expect(openedQueuedPayload({ key: "k1" }, SITE, "AAAA")).toBeUndefined();
    expect(openedQueuedPayload({ key: "k1" }, SITE, "")).toBeUndefined();
  });

  it("AC2: opens under the previous key of a rotation", () => {
    const stored = queuedPayloadOf({ key: "old" }, SITE, PAYLOAD);

    expect(openedQueuedPayload({ key: "new", previousKey: "old" }, SITE, stored)).toEqual(PAYLOAD);
    expect(openedQueuedPayload({ key: "new" }, SITE, stored)).toBeUndefined();
  });

  it("AC2: the envelope is not strict: a field a later build adds is kept, and a text that is no envelope is refused", () => {
    const later = JSON.stringify({ ...PAYLOAD, traceparent: "00-abc-def-01" });

    expect(openedQueuedPayload(undefined, SITE, later)).toMatchObject({
      ...PAYLOAD,
      traceparent: "00-abc-def-01",
    });
    expect(openedQueuedPayload(undefined, SITE, JSON.stringify({ input: 1 }))).toBeUndefined();
    expect(openedQueuedPayload(undefined, SITE, "{not json")).toBeUndefined();
    expect(openedQueuedPayload(undefined, SITE, JSON.stringify([1, 2]))).toBeUndefined();
  });

  it("AC2: each seal is its own: the same payload sealed twice differs", () => {
    expect(queuedPayloadOf({ key: "k" }, SITE, PAYLOAD)).not.toBe(
      queuedPayloadOf({ key: "k" }, SITE, PAYLOAD),
    );
  });

  it("AC2: the envelope's contexts is an object: a string, a number, null, an array or no contexts is no envelope", () => {
    for (const contexts of ["tenant", 7, null, [], [{ tenant: {} }], undefined])
      expect(
        openedQueuedPayload(undefined, SITE, JSON.stringify({ input: 1, contexts })),
      ).toBeUndefined();
    expect(
      openedQueuedPayload(undefined, SITE, JSON.stringify({ input: 1, contexts: {} })),
    ).toEqual({ input: 1, contexts: {} });
  });

  it("AC2: a sealed envelope that is no envelope is refused too, whatever opened it", () => {
    const keys = { key: "k1" };
    for (const payload of [{ input: 1, contexts: "x" }, { input: 1, contexts: null }, { input: 1 }])
      expect(
        openedQueuedPayload(keys, SITE, queuedPayloadOf(keys, SITE, payload as never)),
      ).toBeUndefined();
  });

  it("AC2: security: text beyond ASCII is sealed as UTF-8 and opens whole, and a seal is base64 with the iv and the tag around the body", () => {
    const keys = { key: "k1" };
    const payload = { input: { note: "Привет, мир — €" }, contexts: PAYLOAD.contexts };
    const stored = queuedPayloadOf(keys, SITE, payload);

    expect(openedQueuedPayload(keys, SITE, stored)).toEqual(payload);
    expect(Buffer.from(stored, "base64").length).toBe(
      12 + Buffer.byteLength(JSON.stringify(payload), "utf8") + 16,
    );
  });
});
