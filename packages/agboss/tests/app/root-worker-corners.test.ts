/** #1614 AC4: the corners of the worker's run of a claimed root, on the built-in in-memory stores and on SQLite. */
import { beforeEach, describe } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { jobSearchSqliteApplication } from "./fixtures/root-worker.fixture.js";
import { JobSearchApplication, resetSeen } from "./fixtures/run-input.workflow.js";
import { WORKER_CORNER_INSTANCES, rootWorkerCornerCases } from "./root-worker-corners.cases.js";

beforeEach(resetSeen);

describe("#1614 root worker corners: in-memory stores", () => {
  const test = testWith(JobSearchApplication, {
    storage: "listed",
    instances: WORKER_CORNER_INSTANCES,
  });
  rootWorkerCornerCases(() => test);
});

describe("#1614 root worker corners: SQLite stores", () => {
  rootWorkerCornerCases(() =>
    testWith(jobSearchSqliteApplication(), {
      storage: "listed",
      instances: WORKER_CORNER_INSTANCES,
    }),
  );
});
