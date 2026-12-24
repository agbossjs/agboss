/** Review 0.1.4 B1, A4: `app.enqueue` past its commit point, and a cancel racing a claim, on the in-memory stores and on SQLite. */
import { beforeEach, describe } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { CANCEL_INSTANCES } from "./enqueue-cancel-and-crash.cases.js";
import { enqueueCommitPointCases } from "./enqueue-commit-point.cases.js";
import { jobSearchSqliteApplication } from "./fixtures/root-worker.fixture.js";
import { JobSearchApplication, resetSeen } from "./fixtures/run-input.workflow.js";

beforeEach(resetSeen);

describe("review 0.1.4 B1, A4: in-memory stores", () => {
  const test = testWith(JobSearchApplication, { instances: CANCEL_INSTANCES });
  enqueueCommitPointCases(() => test);
});

describe("review 0.1.4 B1, A4: SQLite stores", () => {
  enqueueCommitPointCases(() =>
    testWith(jobSearchSqliteApplication(), { storage: "listed", instances: CANCEL_INSTANCES }),
  );
});
