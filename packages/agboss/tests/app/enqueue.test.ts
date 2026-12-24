/**
 * #1614 AC2/AC4: `app.enqueue` on the built-in in-memory stores (nothing sealed), on in-memory stores with `piiSecret` and
 * `idempotencySecret` named, and on SQLite with both.
 */
import { afterAll, beforeAll, describe, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { testWith } from "../../src/testing/index.js";
import { enqueueCases } from "./enqueue.cases.js";
import {
  ENQUEUE_IDEMPOTENCY_VARIABLE,
  ENQUEUE_PII_VARIABLE,
  SealedMemoryStorage,
  SealedSqliteStorage,
  enqueueApplication,
} from "./fixtures/enqueue.fixture.js";

const SEAL_KEY = "enqueue-pii-key";

beforeAll(() => {
  vi.stubEnv(ENQUEUE_PII_VARIABLE, SEAL_KEY);
  vi.stubEnv(ENQUEUE_IDEMPOTENCY_VARIABLE, "enqueue-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const plain = enqueueApplication();
describe("#1614 app.enqueue: the built-in in-memory stores", () => {
  enqueueCases(
    testWith(plain.Application, { storage: "listed", instances: [{ role: ExecutionRole.Api }] }),
    {
      Start: plain.Start,
    },
  );
});

const memory = enqueueApplication(SealedMemoryStorage);
describe("#1614 app.enqueue: in-memory stores with piiSecret", () => {
  enqueueCases(
    testWith(memory.Application, { storage: "listed", instances: [{ role: ExecutionRole.Api }] }),
    {
      Start: memory.Start,
      sealKey: SEAL_KEY,
    },
  );
});

const sqlite = enqueueApplication(SealedSqliteStorage);
describe("#1614 app.enqueue: SQLite stores with piiSecret", () => {
  enqueueCases(
    testWith(sqlite.Application, { storage: "listed", instances: [{ role: ExecutionRole.Api }] }),
    {
      Start: sqlite.Start,
      sealKey: SEAL_KEY,
    },
  );
});
