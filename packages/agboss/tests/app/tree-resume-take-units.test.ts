import { beforeEach, describe, expect, it, vi } from "vitest";
import { takeAndMoveResume } from "../../src/app/tree-resume-take.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ResumeReason } from "../../src/core/observability.js";

const mocks = vi.hoisted(() => ({
  endedAtTakeOf: vi.fn(),
  refusedIfFailed: vi.fn(),
  heldUnread: vi.fn(),
  callWithLostPasses: vi.fn(),
  takenPassOf: vi.fn(),
  currentOutputOf: vi.fn(),
}));

vi.mock("../../src/app/take-end.js", () => ({ endedAtTakeOf: mocks.endedAtTakeOf }));
vi.mock("../../src/app/current-output.js", () => ({
  refusedIfFailed: mocks.refusedIfFailed,
  currentOutputOf: mocks.currentOutputOf,
}));
vi.mock("../../src/app/takeover-hold.js", () => ({ heldUnread: mocks.heldUnread }));
vi.mock("../../src/app/tree-resume.js", () => ({ callWithLostPasses: mocks.callWithLostPasses }));
vi.mock("../../src/app/recovery-pass.js", () => ({ takenPassOf: mocks.takenPassOf }));
vi.mock("../../src/app/planned-or-held.js", () => ({
  plannedOrHeld: async (
    _parts: unknown,
    _state: unknown,
    _lease: unknown,
    plan: () => Promise<unknown>,
  ) => ({
    held: undefined,
    planned: await plan(),
  }),
}));

const STATE = { runId: "r-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.endedAtTakeOf.mockResolvedValue(undefined);
  mocks.refusedIfFailed.mockResolvedValue(undefined);
  mocks.heldUnread.mockResolvedValue(undefined);
  mocks.callWithLostPasses.mockResolvedValue({});
  mocks.currentOutputOf.mockResolvedValue({ status: ExecutionStatus.Paused });
});

describe("takeAndMoveResume", () => {
  it("returns held output from heldUnread without planning", async () => {
    const held = { status: ExecutionStatus.Paused };
    mocks.heldUnread.mockResolvedValueOnce(held);
    const lease = { release: vi.fn(() => Promise.resolve()) };
    const parts = {
      deps: { pause: {} },
      paused: {},
      leases: { hold: () => Promise.resolve(lease) },
    } as never;
    const hooks = { isAdmitted: vi.fn(), announce: vi.fn(), moveOn: vi.fn() };

    expect(await takeAndMoveResume(parts, hooks, STATE, {}, undefined, "p-1")).toBe(held);
    expect(mocks.callWithLostPasses).not.toHaveBeenCalled();
    expect(mocks.takenPassOf).not.toHaveBeenCalled();
  });

  it("skips isAdmitted when run is undefined and calls lease.reading.read before announce", async () => {
    const order: string[] = [];
    const read = vi.fn(() => {
      order.push("read");
      return Promise.resolve();
    });
    const lease = { release: vi.fn(() => Promise.resolve()), reading: { read } };
    const planned = { pass: vi.fn(), resume: { taken: [] } };
    mocks.takenPassOf.mockResolvedValueOnce({ reason: ResumeReason.Answered, planned });
    const isAdmitted = vi.fn(() => Promise.resolve(true));
    const announce = vi.fn(() => {
      order.push("announce");
      return Promise.resolve();
    });
    const moveOn = vi.fn(() => Promise.resolve({ status: ExecutionStatus.Finished } as never));
    const parts = {
      deps: { pause: {} },
      paused: {},
      leases: { hold: () => Promise.resolve(lease) },
    } as never;

    await takeAndMoveResume(parts, { isAdmitted, announce, moveOn }, STATE, {}, undefined, "p-1");
    expect(isAdmitted).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(order).toEqual(["read", "announce"]);
    expect(moveOn).toHaveBeenCalledOnce();
  });
});
