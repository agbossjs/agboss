/**
 * #1609: a branch's pause whose own deadline was earlier than its quorum's, then reassigned past it, is clamped to the
 * quorum's deadline and says so. It was recorded as bound by the run's, which has no deadline here: at the quorum's
 * deadline the whole execution failed with `LimitError.Deadline` instead of the join deciding.
 */
import { describe, expect } from "vitest";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record-status.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { PauseExpiryBound } from "../../../src/infrastructure/pause-record.js";
import { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { SWEEP_EVERY } from "../../../src/infrastructure/recovery.js";
import { testWith } from "../../../src/testing/index.js";
import { hours, minutes, seconds } from "../../../src/units/index.js";
import { milliseconds } from "../../calendar/units.js";
import { execute } from "../../helpers/flow.js";
import {
  AuditApplication,
  AuditHoursWorkflowStart,
} from "../fixtures/quorum-working-deadline.fixture.js";

const test = testWith(AuditApplication);
const owner = { ownerId: "alice" };
/** Two working hours after Sunday 09:00 in Tel Aviv. */
const QUORUM_AT = "2026-01-11T09:00:00.000Z";

describe.each([
  ["no deadline of the run", undefined],
  ["a run's deadline after the quorum's", hours(20)],
] as const)(
  "#1609: a reassigned pause clamped by its quorum's deadline, with %s",
  (_name, deadline) => {
    test("is bound by the quorum's, and the join decides at it", async ({ app, clock }) => {
      await clock.advance(
        milliseconds(Date.parse("2026-01-11T07:00:00.000Z") - clock.now().getTime()),
      );
      const paused = await execute(
        app,
        AuditHoursWorkflowStart,
        { text: "supply" },
        { ...owner, ...(deadline === undefined ? {} : { deadline }) },
      );
      const pauses = app.resolve(PausedExecutionRepository);
      const stored = () =>
        pauses.findAllByTenantIdAndRootExecutionId("default", paused.executionId);
      const boundsOf = async () =>
        (await stored()).map((pause) => [pause.expiryBound, pause.expiresAt?.toISOString()]);
      for (const { pauseId } of await stored()) {
        await app.setPauseTimeout({ pauseId, timeout: minutes(30) }, owner);
        await app.reassignPause({ pauseId, assignees: ["bob"], timeout: hours(9) }, owner);
      }

      expect(await boundsOf()).toEqual([
        [PauseExpiryBound.Quorum, QUORUM_AT],
        [PauseExpiryBound.Quorum, QUORUM_AT],
      ]);

      await clock.advance(hours(2));
      await clock.advance(SWEEP_EVERY);
      await clock.advance(seconds(20));
      const record = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", paused.executionId);
      expect(record).toMatchObject({
        status: ExecutionRecordStatus.Answered,
        route: [
          "audit-hours-workflow-start",
          "draft-contract-action",
          "contract-rejected-workflow-finish",
        ],
      });
    });
  },
);
