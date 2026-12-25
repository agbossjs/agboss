/** #1890: a root paused before it began, on the built-in in-memory stores and on SQLite. */
import { afterEach, beforeEach, describe, vi } from "vitest";
import { testWith } from "../../src/testing/index.js";
import {
  jobSearchSqliteApplication,
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { JobSearchApplication, resetSeen } from "./fixtures/run-input.workflow.js";
import {
  PAUSED_ROOT_INSTANCES,
  parkedKeyCase,
  pausedQueuedRootCases,
} from "./paused-queued-root.cases.js";

beforeEach(resetSeen);

describe("#1890 a paused queued root: in-memory stores", () => {
  const test = testWith(JobSearchApplication, { instances: PAUSED_ROOT_INSTANCES });
  pausedQueuedRootCases(() => test);
  parkedKeyCase(() => test);
});

describe("#1890 a paused queued root: SQLite stores", () => {
  pausedQueuedRootCases(() =>
    testWith(jobSearchSqliteApplication(), {
      instances: PAUSED_ROOT_INSTANCES,
      storage: "listed",
    }),
  );
});

describe("#1890 a paused queued root: SQLite stores with an idempotencySecret", () => {
  beforeEach(() => {
    vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "paused-root-pii-key");
    vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "paused-root-idempotency-key");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  parkedKeyCase(() =>
    testWith(sealedJobSearchApplication("sqlite"), {
      instances: PAUSED_ROOT_INSTANCES,
      storage: "listed",
    }),
  );
});
