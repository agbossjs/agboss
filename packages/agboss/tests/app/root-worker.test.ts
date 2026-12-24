/** #1614 AC2, AC4: the root queue's worker side, on the built-in in-memory stores and on SQLite. */
import { beforeEach, describe } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { ROOT_WORKER_INSTANCES, rootWorkerCases } from "./root-worker.cases.js";
import { jobSearchSqliteApplication } from "./fixtures/root-worker.fixture.js";
import { JobSearchApplication, resetSeen } from "./fixtures/run-input.workflow.js";

beforeEach(resetSeen);

describe("#1614 root worker: in-memory stores", () => {
  const test = testWith(JobSearchApplication, {
    storage: "listed",
    instances: ROOT_WORKER_INSTANCES,
  });
  rootWorkerCases(() => test);
});

describe("#1614 root worker: SQLite stores", () => {
  rootWorkerCases(() =>
    testWith(jobSearchSqliteApplication(), { storage: "listed", instances: ROOT_WORKER_INSTANCES }),
  );
});
