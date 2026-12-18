/**
 * #1614 AC3: `app.enqueueResume` is the first phase of a resume and nothing more — the answer recorded, no lease taken, no step
 * run in this process (an `Ingress` instance too) — and a worker's sweep continues the tree.
 */
import { describe, expect, beforeEach } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { PauseStatus } from "../../src/infrastructure/paused-execution.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionOperation } from "../../src/core/observability.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  Apply,
  JobSearchApplication,
  resetSeen,
  SearchStart,
  Searcher,
  seen,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

const approve = { approved: true };
const test = testWith(JobSearchApplication, {
  instances: [
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker },
  ],
});

beforeEach(resetSeen);

/** The instances of the test by their roles: a front that runs the tree, an ingress that only takes answers, a worker. */
function instancesOf(apps: readonly TestApp[]): {
  readonly api: TestApp;
  readonly ingress: TestApp;
  readonly worker: TestApp;
} {
  const [api, ingress, worker] = apps;
  if (api === undefined || ingress === undefined || worker === undefined)
    throw new Error("the test runs three instances");
  return { api, ingress, worker };
}

describe("#1614 AC3: app.enqueueResume", () => {
  test("AC3: an Ingress instance records the answer — the pause is resolved, the root record running, no step run", async ({
    apps,
    mockModel,
  }) => {
    const { api, ingress } = instancesOf(apps);
    // the tree is not moved here: the model's second turn is never asked for
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    expect(paused.status).toBe(ExecutionStatus.Paused);
    const request = answerOf(paused, approve);

    const recorded = await ingress.enqueueResume(request);

    expect(recorded).toEqual({
      pauseId: request.pauseId,
      rootExecutionId: paused.executionId,
      threadId: paused.threadId,
      tenantId: "default",
      status: "recorded",
    });
    const pause = await ingress
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndPauseId("default", request.pauseId);
    expect(pause?.status).toBe(PauseStatus.Resolved);
    const record = await ingress
      .resolve(ExecutionRecordRepository)
      .findByTenantIdAndRunId("default", paused.executionId);
    expect(record?.status).toBe("running");
    // the tree was not moved here: the approved tool has not run
    expect(seen.tools).toHaveLength(0);
  });

  test("AC3: a second answer of the same pause is refused", async ({ apps, mockModel }) => {
    const { api, ingress } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    const request = answerOf(paused, approve);
    await ingress.enqueueResume(request);

    await expect(ingress.enqueueResume(request)).rejects.toMatchObject({ kind: "closed" });
  });

  test("AC3: the sweep of a worker continues the recorded answer to the finish", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const { api, ingress, worker } = instancesOf(apps);
    mockModel(Searcher).thenReturn(
      callTool(Apply, { text: "job 1" }),
      replyWith(ShortlistDto, { text: "Applied." }),
    );
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    await worker.ready();
    await ingress.enqueueResume(answerOf(paused, approve));

    await clock.advance(seconds(31));

    await expect.poll(() => seen.tools.length).toBe(1);
  });
  test("AC3: app.resume on an instance that runs trees records the answer and continues the tree under its lease", async ({
    apps,
    mockModel,
  }) => {
    const { api } = instancesOf(apps);
    mockModel(Searcher).thenReturn(
      callTool(Apply, { text: "job 1" }),
      replyWith(ShortlistDto, { text: "Applied." }),
    );
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });

    const done = await api.resume(answerOf(paused, approve));

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(seen.tools).toHaveLength(1);
  });
});
