/**
 * #1614 AC4: `app.eraseData` and the durable root queue, on the in-memory stores and on SQLite — both with `piiSecret` and
 * `idempotencySecret` named, so the queued payloads are sealed and a business key can be kept.
 */
import { afterAll, beforeAll, beforeEach, describe, vi } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { ERASURE_INSTANCES, enqueueErasureCases } from "./enqueue-erasure.cases.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { resetSeen } from "./fixtures/run-input.workflow.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "root-erasure-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "root-erasure-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);

describe("#1614 erasure of queued roots: in-memory stores", () => {
  const test = testWith(sealedJobSearchApplication("memory"), {
    storage: "listed",
    instances: ERASURE_INSTANCES,
  });
  enqueueErasureCases(() => test);
});

describe("#1614 erasure of queued roots: SQLite stores", () => {
  enqueueErasureCases(() =>
    testWith(sealedJobSearchApplication("sqlite"), {
      storage: "listed",
      instances: ERASURE_INSTANCES,
    }),
  );
});
