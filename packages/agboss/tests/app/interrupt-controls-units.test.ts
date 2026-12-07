/**
 * #1465 (cancel shard) — the controls of an execution from outside (`interrupt-controls.ts`): a cancel and an unpause run the
 * code of a build, so an instance that registered none refuses them before anything is loaded; a stop and a pause only write
 * marks and ask nothing of the build. An application with no build to ask (no `ownBuild`) passes every call on as it is.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { interruptControlsOf } from "../../src/app/interrupt-controls.js";
import type { CancelThreadParts } from "../../src/app/cancel-thread.js";
import type { TreeMoves } from "../../src/app/tree-move-types.js";
import { asFixture } from "../helpers/as-fixture.js";

const calls = vi.hoisted(() => ({
  cancelThread: vi.fn(),
  stopThread: vi.fn(),
  pauseThread: vi.fn(),
  unpauseThread: vi.fn(),
}));
vi.mock("../../src/app/cancel-thread.js", () => ({
  cancelThread: (...args: unknown[]) => calls.cancelThread(...args) as unknown,
}));
vi.mock("../../src/app/stop-thread.js", () => ({
  stopThread: (...args: unknown[]) => calls.stopThread(...args) as unknown,
}));
vi.mock("../../src/app/pause-thread.js", () => ({
  pauseThread: (...args: unknown[]) => calls.pauseThread(...args) as unknown,
}));
vi.mock("../../src/app/unpause-thread.js", () => ({
  unpauseThread: (...args: unknown[]) => calls.unpauseThread(...args) as unknown,
}));

beforeEach(() => {
  for (const call of Object.values(calls)) call.mockReset();
});

const PARTS = asFixture<CancelThreadParts>({ marker: "parts" });
const MOVES = asFixture<TreeMoves>({ marker: "moves" });

const CONTROLS = [
  ["cancel", "cancelThread", false],
  ["stop", "stopThread", false],
  ["pause", "pauseThread", false],
  ["unpause", "unpauseThread", true],
] as const;

describe("#1465: the controls an instance with no registered build refuses", () => {
  it.each([CONTROLS[0], CONTROLS[3]])(
    "%s asks the build first and is refused with its error: nothing is loaded or written",
    async (control, call) => {
      const assertRegistered = vi.fn(() => {
        throw new Error("this instance registered no build");
      });

      await expect(
        interruptControlsOf(PARTS, MOVES, { assertRegistered })[control]("thread-1"),
      ).rejects.toThrow("this instance registered no build");

      expect(assertRegistered).toHaveBeenCalledTimes(1);
      expect(calls[call]).not.toHaveBeenCalled();
    },
  );

  it.each([CONTROLS[1], CONTROLS[2]])(
    "%s asks nothing of the build: it only writes a mark",
    async (control, call) => {
      const assertRegistered = vi.fn();
      calls[call].mockResolvedValue("done");

      await interruptControlsOf(PARTS, MOVES, { assertRegistered })[control]("thread-1");

      expect(assertRegistered).not.toHaveBeenCalled();
      expect(calls[call]).toHaveBeenCalledTimes(1);
    },
  );
});

describe("#1465: what a control passes on", () => {
  it.each(CONTROLS)(
    "%s: the thread and its options as they came, the answer as it is — with a registered build and with none to ask",
    async (control, call, isMove) => {
      const options = { ownerId: "op", reason: "why" };
      const expectedParts = isMove ? { ...PARTS, moves: MOVES } : PARTS;
      const assertRegistered = vi.fn();
      for (const ownBuild of [{ assertRegistered }, undefined]) {
        calls[call].mockReset();
        calls[call].mockResolvedValue(`${control} answer`);
        const controls = interruptControlsOf(PARTS, MOVES, ownBuild);

        expect(await controls[control]("thread-1", options)).toBe(`${control} answer`);
        expect(calls[call]).toHaveBeenLastCalledWith(expectedParts, "thread-1", options);
      }
    },
  );

  it.each(CONTROLS)(
    "%s without options is called with none: an empty object",
    async (control, call) => {
      calls[call].mockResolvedValue("answer");

      await interruptControlsOf(PARTS, MOVES)[control]("thread-1");

      expect(calls[call].mock.calls[0]?.[2]).toStrictEqual({});
    },
  );
});
