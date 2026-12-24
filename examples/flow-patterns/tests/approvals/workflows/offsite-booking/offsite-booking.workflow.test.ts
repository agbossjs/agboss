import { PauseError } from "@agboss/core";
import { afterEach, describe, expect, vi } from "vitest";
import { ExecutionStatus, PauseKind, type ExecutionOutput } from "@agboss/core";
import { callTool, replyWith, TestConcurrency, testWith } from "@agboss/core/testing";
import { FlightBuyerAgent } from "../../../../src/approvals/agents/flight-buyer/flight-buyer.agent.js";
import { VenueBuyerAgent } from "../../../../src/approvals/agents/venue-buyer/venue-buyer.agent.js";
import { FlightBookingDto } from "../../../../src/approvals/dto/flight-booking.dto.js";
import { VenueBookingDto } from "../../../../src/approvals/dto/venue-booking.dto.js";
import { ApprovalTerminal } from "../../../../src/approvals/services/approval-terminal.service.js";
import { PlacePurchaseTool } from "../../../../src/approvals/tools/place-purchase.tool.js";
import { OffsiteBookingWorkflowFinish } from "../../../../src/approvals/workflows/offsite-booking/offsite-booking.workflow-finish.js";
import { OffsiteBookingWorkflowStart } from "../../../../src/approvals/workflows/offsite-booking/offsite-booking.workflow-start.js";
import { FlowPatternsApplication } from "../../../../src/flow-patterns.application.js";
import { instancesFilePerTest } from "../../../storages/support/instances-file.js";

/** Two approvals at once (#267, #346 AC2): two buyers side by side, each purchase a pause. */

const test = testWith(FlowPatternsApplication, { storage: "listed" });
const realTest = testWith(FlowPatternsApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
});

const OWNER = { ownerId: "offsite-organiser" };
const REQUEST = { text: "Offsite: Lakeside Lodge for $1800, flights TLV → LIS for $2400" };
const VENUE = { item: "Lakeside Lodge", amountUsd: 1800 };
const FLIGHTS = { item: "flights TLV → LIS", amountUsd: 2400 };
const APPROVE = { approved: true };
const DECLINE = { approved: false, reason: "too expensive" };

/** The id of the pause the agent's purchase waits in (a thread owner's pause lists it). */
function pauseIdOf(result: ExecutionOutput, agent: string): string {
  const pauseId = result.pending.find((pause) => pause.step === agent)?.pauseId;
  if (pauseId === undefined) throw new Error(`no pause of ${agent} is pending`);
  return pauseId;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("two purchases wait for the thread's owner at once", () => {
  test("both pauses are pending, each question asked once", async ({
    app,
    mockModel,
    mockService,
  }) => {
    const terminal = mockService(ApprovalTerminal);
    mockModel(VenueBuyerAgent).thenReturn(callTool(PlacePurchaseTool, VENUE));
    mockModel(FlightBuyerAgent).thenReturn(callTool(PlacePurchaseTool, FLIGHTS));

    const paused = await app.execute(OffsiteBookingWorkflowStart, REQUEST, OWNER);

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(
      paused.pending.map((pause) => [
        pause.step,
        pause.kind === PauseKind.Approval ? pause.input : pause.kind,
      ]),
    ).toEqual([
      ["venue-buyer-agent", VENUE],
      ["flight-buyer-agent", FLIGHTS],
    ]);
    expect(terminal.print.mock.calls).toHaveLength(2);
  });

  realTest(
    "both answered at once: the run goes on, each branch with its own answer",
    async ({ app, mockModel, mockService }) => {
      const terminal = mockService(ApprovalTerminal);
      mockModel(VenueBuyerAgent).thenReturn(
        callTool(PlacePurchaseTool, VENUE),
        replyWith(VenueBookingDto, { venue: "Lakeside Lodge", isBooked: true }),
      );
      mockModel(FlightBuyerAgent).thenReturn(
        callTool(PlacePurchaseTool, FLIGHTS),
        replyWith(FlightBookingDto, { route: "TLV → LIS", isBooked: false }),
      );
      const paused = await app.execute(OffsiteBookingWorkflowStart, REQUEST, OWNER);

      const results = await Promise.all([
        app.resume({ pauseId: pauseIdOf(paused, "venue-buyer-agent"), decision: APPROVE }, OWNER),
        app.resume({ pauseId: pauseIdOf(paused, "flight-buyer-agent"), decision: DECLINE }, OWNER),
      ]);

      const finished = results.find((result) => result.status === ExecutionStatus.Finished);
      expect(finished).toFinishWith(OffsiteBookingWorkflowFinish, {
        summary: "venue Lakeside Lodge: booked; flights TLV → LIS: declined",
      });
      expect(terminal.print.mock.calls).toHaveLength(2);
    },
  );

  test("one answer pressed twice: the second gets PauseError.Closed", async ({
    app,
    mockModel,
    mockService,
  }) => {
    mockService(ApprovalTerminal);
    mockModel(VenueBuyerAgent).thenReturn(
      callTool(PlacePurchaseTool, VENUE),
      replyWith(VenueBookingDto, { venue: "Lakeside Lodge", isBooked: true }),
    );
    mockModel(FlightBuyerAgent).thenReturn(callTool(PlacePurchaseTool, FLIGHTS));
    const paused = await app.execute(OffsiteBookingWorkflowStart, REQUEST, OWNER);
    const answer = { pauseId: pauseIdOf(paused, "venue-buyer-agent"), decision: APPROVE };
    const first = await app.resume(answer, OWNER);

    await expect(app.resume(answer, OWNER)).rejects.toBeInstanceOf(PauseError.Closed);
    expect(first.pending.map((pause) => pause.step)).toEqual(["flight-buyer-agent"]);
  });

  test("the terminal channel prints the purchase with its pause's id", async ({
    app,
    mockModel,
  }) => {
    const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    mockModel(VenueBuyerAgent).thenReturn(callTool(PlacePurchaseTool, VENUE));
    mockModel(FlightBuyerAgent).thenReturn(callTool(PlacePurchaseTool, FLIGHTS));

    const paused = await app.execute(OffsiteBookingWorkflowStart, REQUEST, OWNER);

    expect(output).toHaveBeenCalledWith(
      `\n[APPROVAL REQUIRED] Lakeside Lodge for $1800 (pause ${pauseIdOf(paused, "venue-buyer-agent")})\n`,
    );
  });
});

/** Two instances on one SQLite file (#265): the pause is found and resumed by the other one. */
const twoInstances = testWith(FlowPatternsApplication, { storage: "listed", instances: 2 });

describe("two instances on one file", () => {
  // the two instances share a file; the tests above stay in memory (#1698)
  instancesFilePerTest();

  twoInstances(
    "paused on one instance, answered on the other: the other finishes it",
    async ({ apps, mockModel, mockService }) => {
      mockService(ApprovalTerminal);
      mockModel(VenueBuyerAgent).thenReturn(
        callTool(PlacePurchaseTool, VENUE),
        replyWith(VenueBookingDto, { venue: "Lakeside Lodge", isBooked: true }),
      );
      mockModel(FlightBuyerAgent).thenReturn(
        callTool(PlacePurchaseTool, FLIGHTS),
        replyWith(FlightBookingDto, { route: "TLV → LIS", isBooked: true }),
      );
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances expected");
      const paused = await first.execute(OffsiteBookingWorkflowStart, REQUEST, OWNER);

      await second.resume(
        { pauseId: pauseIdOf(paused, "venue-buyer-agent"), decision: APPROVE },
        OWNER,
      );
      const finished = await second.resume(
        { pauseId: pauseIdOf(paused, "flight-buyer-agent"), decision: APPROVE },
        OWNER,
      );

      expect(finished).toFinishWith(OffsiteBookingWorkflowFinish, {
        summary: "venue Lakeside Lodge: booked; flights TLV → LIS: booked",
      });
      // the file is this test's own (#550): a test's ids start again at thread-1 / execution-1, so
      // a file another test wrote would hold other trees under the same ids
      expect([paused.threadId, paused.executionId]).toEqual(["thread-1", "execution-1"]);
    },
  );
});
