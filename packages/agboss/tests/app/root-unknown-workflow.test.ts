/** #1609: a claimed root of a workflow the application does not have: when it ends, what its record says, and what is left alone. */
import { describe, expect, it, vi } from "vitest";
import { endOfUnknownWorkflow } from "../../src/app/remote/root-unknown-workflow.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { PayloadCodec } from "../../src/storage/payload-codec.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";

const WHY = "no worker of this application has the workflow other: it waited 5 s for one";

async function endedAfter(
  waited: number,
  { record, isMoved = true }: { record?: { id: string }; isMoved?: boolean } = {},
) {
  const clock = new VirtualClock();
  const row = queuedRoot("r-1", { workflow: "other", queuedAt: clock.now() });
  await clock.advance(seconds(waited));
  const records = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(record as never)),
    completeIfStatus: vi.fn(() => Promise.resolve(isMoved)),
    findByStatus: vi.fn(),
  };
  const codec = new PayloadCodec(undefined, [], seconds(5));
  return { end: await endOfUnknownWorkflow({ records, clock, codec }, row), records };
}

describe("#1609: endOfUnknownWorkflow", () => {
  it("within its wait it is no end, and nothing is read: another worker may have the workflow", async () => {
    const { end, records } = await endedAfter(4, { record: { id: "t-1" } });

    expect(end).toBeUndefined();
    expect(records.findByTenantIdAndRunId).not.toHaveBeenCalled();
  });

  it("at the wait its queued record ends failed with the reason, and the row with it", async () => {
    const { end, records } = await endedAfter(5, { record: { id: "t-1" } });

    expect(end).toEqual({ kind: "ended", status: "failed" });
    expect(records.findByTenantIdAndRunId).toHaveBeenCalledWith("default", "r-1");
    expect(records.completeIfStatus).toHaveBeenCalledExactlyOnceWith(
      "t-1",
      ExecutionRecordStatus.Queued,
      expect.objectContaining({ status: "failed", stopReason: WHY, costUsd: 0, steps: [] }),
      { reason: WHY },
    );
  });

  it("with no record the row's end says why", async () => {
    expect((await endedAfter(5)).end).toEqual({ kind: "ended", status: "failed", unrecorded: WHY });
  });

  it("a root whose record moved on is not ended", async () => {
    expect((await endedAfter(5, { record: { id: "t-1" }, isMoved: false })).end).toBeUndefined();
  });
});
