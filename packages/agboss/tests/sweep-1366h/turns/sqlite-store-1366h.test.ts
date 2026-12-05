import { usd } from "../../../src/units/index.js";
/**
 * #1366: the SQLite turn store — a store made without an id generator mints distinct thread ids; `close` closes the connection.
 */
import { describe, expect, it } from "vitest";
import { createSqliteTurnStore, type NewTurn } from "../../../src/turns/index.js";

const turn = (overrides: Partial<NewTurn> = {}): NewTurn => ({
  runId: "run-1",
  threadId: "t",
  tenantId: "default",
  workflow: "b",
  task: "task",
  replyWith: "reply",
  status: "answered",
  stopReason: "done",
  route: ["alpha"],
  steps: [{ agent: "alpha", content: "reply" }],
  costUsd: usd(0.25),
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: null,
  configHash: null,
  ...overrides,
});

describe("#1366: a store without an id generator", () => {
  it("mints a distinct id for each new thread", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());

    const ids = [
      await store.createThread({ workflow: "b", tenantId: "default" }),
      await store.createThread({ workflow: "b", tenantId: "default" }),
    ];

    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.length > 0)).toBe(true);
    store.close();
  });
});

describe("#1366: closing the store", () => {
  it("closes its connection: nothing can be read from it afterwards", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());
    await store.createThread({ workflow: "b", tenantId: "default" });

    store.close();

    expect(() => store.lastTurns("default", "t", 1)).toThrow(Error);
  });
});
