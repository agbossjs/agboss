/**
 * #1356, #1458 (cancel shard) — the marks of a tree's lease row as the app asks them (`lease-marks.ts`): each one is the
 * repository's own call with the arguments as they came, and its answer as it is — the cancel's, the stop's, the pause's
 * and the framework hold's.
 */
import { describe, expect, it, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { leaseMarksOf } from "../../src/app/lease-marks.js";
import type { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

/** Each mark and the number of arguments it passes on. */
const ARITY = {
  requestCancel: 3,
  isCancelRequested: 1,
  requestStop: 3,
  stopOf: 1,
  markedOf: 1,
  requestPause: 3,
  unpause: 2,
  pauseOf: 1,
  raiseFrameworkHold: 3,
  clearFrameworkHold: 3,
  listFrameworkHolds: 1,
} as const;
/** The second argument where any text will not do: a mode is checked before the repository is asked (#1626). */
const SECOND: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["requestStop", InterruptMode.AfterStep],
  ["requestPause", { mode: InterruptMode.Immediate }],
]);
const METHODS = Object.keys(ARITY) as (keyof typeof ARITY)[];

describe("#1458: the marks of a lease row as the app asks them", () => {
  it.each(METHODS.map((method, index) => [method, index] as const))(
    "%s is the repository's call, with the arguments as they came and its answer as it is",
    async (method, index) => {
      const answers = METHODS.map((name) => `answer of ${name}`);
      const repository = Object.fromEntries(
        METHODS.map((name, at) => [name, vi.fn((..._args: unknown[]) => answers[at])]),
      );
      const marks = leaseMarksOf(asFixture<ExecutionLeaseRepository>(repository));
      const second = SECOND.get(method) ?? "second";
      const args = [{ tenantId: "acme", rootExecutionId: "root-1" }, second, "third"];

      const answer: unknown = await Reflect.apply(marks[method], marks, args);

      expect(answer).toBe(answers[index]);
      // a call of the mark reaches its own repository method, once, and no other
      for (const name of METHODS) {
        expect(repository[name]).toHaveBeenCalledTimes(name === method ? 1 : 0);
      }
      expect(repository[method]?.mock.calls[0]).toEqual(args.slice(0, ARITY[method]));
    },
  );

  it("names StopOptions and PauseExecutionOptions when given an invalid mode", async () => {
    const repository = {
      requestStop: vi.fn(),
      requestPause: vi.fn(),
    };
    const marks = leaseMarksOf(asFixture<ExecutionLeaseRepository>(repository));
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };

    const invalidMode: unknown = "invalid";
    await expect(
      Reflect.apply(marks.requestStop, marks, [tree, invalidMode]),
    ).rejects.toMatchObject({
      dto: "StopOptions",
    });
    await expect(
      Reflect.apply(marks.requestPause, marks, [tree, { mode: invalidMode }]),
    ).rejects.toMatchObject({
      dto: "PauseExecutionOptions",
    });
    expect(repository.requestStop).not.toHaveBeenCalled();
    expect(repository.requestPause).not.toHaveBeenCalled();
  });
});
