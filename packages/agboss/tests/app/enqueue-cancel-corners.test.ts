/** #1614 AC4: the corners of cancel and stop of a queued root, on the built-in in-memory stores and on SQLite. */
import { beforeEach, describe } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { CORNER_INSTANCES, enqueueCancelCornerCases } from "./enqueue-cancel-corners.cases.js";
import { jobSearchSqliteApplication } from "./fixtures/root-worker.fixture.js";
import { JobSearchApplication, resetSeen } from "./fixtures/run-input.workflow.js";

beforeEach(resetSeen);

describe("#1614 cancel corners of a queued root: in-memory stores", () => {
  const test = testWith(JobSearchApplication, { storage: "listed", instances: CORNER_INSTANCES });
  enqueueCancelCornerCases(() => test);
});

describe("#1614 cancel corners of a queued root: SQLite stores", () => {
  enqueueCancelCornerCases(() =>
    testWith(jobSearchSqliteApplication(), { storage: "listed", instances: CORNER_INSTANCES }),
  );
});
