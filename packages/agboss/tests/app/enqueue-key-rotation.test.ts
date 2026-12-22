/**
 * #1614 AC2 with #825's rotation: a root queued under a business key before `idempotencySecret` rotates, retried while
 * the previous secret is still named (`previousIdempotencySecret`), is the same root — `{ deduplicated: true }`, nothing
 * queued twice — and another input under that key is still `IdempotencyError.KeyConflict`. Once the previous secret is
 * removed, the old row is no longer found: what the previous secret alone made it match. One SQLite file, `Api`
 * instances (nothing claims the queued roots).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import type { App } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import type { Class } from "../../src/components/injection.js";
import {
  ChargeOrderStart,
  RotationAfterApplication,
  RotationBeforeApplication,
  RotationDuringApplication,
} from "./fixtures/rotation/rotation.application.js";

const folder = mkdtempSync(join(tmpdir(), "agboss-enqueue-rotation-"));
let file = "";
let opened: App[] = [];

/** An `Api` instance of `application` on the test's file, both keys in its process. */
async function instanceOf(application: Class): Promise<App> {
  const processEnv = {
    ROTATION_SQLITE_PATH: file,
    ROTATION_IDEMPOTENCY_KEY_V1: "key-before-the-rotation",
    ROTATION_IDEMPOTENCY_KEY_V2: "key-after-the-rotation",
    ROTATION_OPENROUTER_API_KEY: "sk-unused",
  };
  const app = await createTestAppWith(application, { processEnv, role: ExecutionRole.Api });
  opened.push(app);
  return app;
}

/** Closes an instance (its connection too) before the next one opens the file. */
async function closed(app: App): Promise<void> {
  await app.close();
  opened = opened.filter((open) => open !== app);
}

/** The rows of the root queue on the file. */
const queuedOn = (path: string): number => {
  const database = new DatabaseSync(path);
  try {
    const row = database.prepare("SELECT count(*) AS n FROM root_execution_queue").get() as {
      readonly n: number;
    };
    return row.n;
  } finally {
    database.close();
  }
};

const ORDER = { orderId: "42", amountUsd: 10 };
const KEY = { idempotencyKey: "order:42" };

const enqueue = (app: App, input: unknown) =>
  app.enqueue(ChargeOrderStart, input as never, ...([KEY] as [never]));

beforeEach(() => {
  file = join(folder, `rotation-${String(Date.now())}-${String(Math.random()).slice(2)}.sqlite`);
});

afterEach(async () => {
  for (const app of opened) await app.close();
  opened = [];
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** The root queued under the business key before the rotation. */
async function queuedBefore() {
  const before = await instanceOf(RotationBeforeApplication);
  const first = await enqueue(before, ORDER);
  await closed(before);
  expect(first.deduplicated).toBe(false);
  return first;
}

describe("#1614 AC2: app.enqueue across an idempotencySecret rotation", { timeout: 60_000 }, () => {
  it("queued before, retried during it: the same root replays with deduplicated: true, nothing queued twice", async () => {
    const first = await queuedBefore();

    const retried = await enqueue(await instanceOf(RotationDuringApplication), ORDER);

    expect(retried).toMatchObject({
      deduplicated: true,
      executionId: first.executionId,
      threadId: first.threadId,
    });
    expect(queuedOn(file)).toBe(1);
  });

  it("queued before, another input under the key during it: IdempotencyError.KeyConflict, nothing queued", async () => {
    await queuedBefore();

    const during = await instanceOf(RotationDuringApplication);
    const conflict = await enqueue(during, { ...ORDER, amountUsd: 11 }).catch(
      (error: unknown) => error,
    );

    expect(conflict).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect(queuedOn(file)).toBe(1);
  });

  it("after the previous secret is removed: the row keyed under it is not found — a new root is queued", async () => {
    const first = await queuedBefore();

    const after = await enqueue(await instanceOf(RotationAfterApplication), ORDER);

    expect(after.deduplicated).toBe(false);
    expect(after.executionId).not.toBe(first.executionId);
    expect(queuedOn(file)).toBe(2);
  });
});
