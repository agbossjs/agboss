/** #1614 AC4: cancel and stop of a queued root, on the built-in in-memory stores and on SQLite. */
import { beforeEach, describe } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { CANCEL_INSTANCES, enqueueCancelCases } from "./enqueue-cancel-and-crash.cases.js";
import { jobSearchSqliteApplication } from "./fixtures/root-worker.fixture.js";
import { JobSearchApplication, resetSeen } from "./fixtures/run-input.workflow.js";

beforeEach(resetSeen);

describe("#1614 cancel of a queued root: in-memory stores", () => {
  const test = testWith(JobSearchApplication, { storage: "listed", instances: CANCEL_INSTANCES });
  enqueueCancelCases(() => test);
});

describe("#1614 cancel of a queued root: SQLite stores", () => {
  enqueueCancelCases(() =>
    testWith(jobSearchSqliteApplication(), { storage: "listed", instances: CANCEL_INSTANCES }),
  );
});
