/**
 * #1230 (#1194): the SQLite Turn store reads a text that IS JSON but of the wrong type — null, a number, an
 * object where a text or a list is kept — and a column of the wrong type (a BLOB) as the coded
 * `StoreError.UnreadableRecord`, never a raw ZodError, and quotes no stored value.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { usd } from "../../src/units/index.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";

const SECRET = "ssn-078-05-1230";
const WRONG: readonly (readonly [string, string])[] = [
  ["null", "null"],
  ["a number", "42"],
  ["an object", JSON.stringify({ startInput: SECRET })],
  ["a list of numbers", "[1,2]"],
];
const BLOB = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

/** A text column of a turn row, the record the refusal names, and a JSON that is right for it. */
const TURN_COLUMNS: readonly (readonly [string, string])[] = [
  ["task", "turn task"],
  ["replyWith", "turn answer"],
  ["stop_reason", "turn stop reason"],
  ["route", "turn route"],
  ["steps", "turn steps"],
];

/** A store on a file with one turn and one summary, and the file's path. */
async function seeded(): Promise<{ path: string; turnId: string; threadId: string }> {
  const path = join(await mkdtemp(join(tmpdir(), "terns-1230-")), "turns.sqlite");
  const store = createSqliteTurnStore(path, () => new Date());
  const threadId = await store.createThread({ workflow: "b", tenantId: "default" });
  const turn = await store.append({
    runId: "run-1230",
    threadId,
    tenantId: "default",
    workflow: "b",
    task: "task",
    replyWith: "answer",
    status: "answered",
    stopReason: "done",
    route: ["alpha"],
    steps: [{ agent: "alpha", content: "answer" }],
    costUsd: usd(0),
    promptVersion: "p",
    modelVersion: "m",
    replayOf: null,
    configVersion: null,
    configHash: null,
  });
  await store.addSummary({
    tenantId: "default",
    threadId,
    workflow: "b",
    memory: "c",
    fromTurnId: turn.id,
    toTurnId: turn.id,
    turns: 1,
    text: "summary",
    costUsd: usd(0),
  });
  store.close();
  return { path, turnId: turn.id, threadId };
}

async function rejection(read: () => Promise<unknown>): Promise<unknown> {
  return Promise.resolve()
    .then(read)
    .then(
      () => new Error("it was read"),
      (thrown: unknown) => thrown,
    );
}

function expectRefusal(error: unknown, record: string): void {
  expect(error, "the read must refuse with the coded error").toBeInstanceOf(
    StoreError.UnreadableRecord,
  );
  expect(error).toMatchObject({ code: "store.unreadable-record", record });
  const shown = inspect(error, { depth: 10 });
  expect(shown).not.toContain(SECRET);
  expect(shown).not.toContain("startInput");
}

describe("#1230: a stored turn value of the wrong type is unreadable, not a ZodError", () => {
  describe.each(TURN_COLUMNS)("the turn's %s column", (column, record) => {
    it.each(WRONG)("%s", async (name, json) => {
      const { path, turnId } = await seeded();
      const raw = new DatabaseSync(path);
      raw.prepare(`UPDATE terns SET ${column} = ? WHERE id = ?`).run(json, turnId);
      raw.close();
      const store = createSqliteTurnStore(path, () => new Date());

      const error = await rejection(() => store.byIds([turnId]));
      store.close();

      expectRefusal(error, record);
    });
  });

  describe("a summary's text", () => {
    it.each(WRONG)("%s", async (_name, json) => {
      const { path, threadId } = await seeded();
      const raw = new DatabaseSync(path);
      raw.prepare("UPDATE summaries SET text = ?").run(json);
      raw.close();
      const store = createSqliteTurnStore(path, () => new Date());

      const error = await rejection(() => store.latestSummaries("default", threadId, "c", 1));
      store.close();

      expectRefusal(error, "turn summary text");
    });
  });

  it("a text nested too deep is unreadable, not a RangeError", async () => {
    const { path, turnId } = await seeded();
    const raw = new DatabaseSync(path);
    raw
      .prepare("UPDATE terns SET route = ? WHERE id = ?")
      .run("[".repeat(100_000) + "]".repeat(100_000), turnId);
    raw.close();
    const store = createSqliteTurnStore(path, () => new Date());

    const error = await rejection(() => store.byIds([turnId]));
    store.close();

    expectRefusal(error, "turn route");
  });
});

describe("#1230: a turn column of the wrong type (a BLOB) is the coded unreadable refusal", () => {
  it.each(["task", "route", "steps", "replyWith"])("the %s column", async (column) => {
    const { path, turnId } = await seeded();
    const raw = new DatabaseSync(path);
    raw.prepare(`UPDATE terns SET ${column} = ? WHERE id = ?`).run(BLOB, turnId);
    raw.close();
    const store = createSqliteTurnStore(path, () => new Date());

    const error = await rejection(() => store.byIds([turnId]));
    store.close();

    expectRefusal(error, "turn");
  });

  it("a summary's text column", async () => {
    const { path, threadId } = await seeded();
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE summaries SET text = ?").run(BLOB);
    raw.close();
    const store = createSqliteTurnStore(path, () => new Date());

    const error = await rejection(() => store.latestSummaries("default", threadId, "c", 1));
    store.close();

    expectRefusal(error, "turn summary");
  });
});
