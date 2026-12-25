/**
 * #1615: a run that waits in the queue holds its schedule up, and one that no worker may start does so for good. The schedule
 * says so, with what an operator needs to end it: once for a run, then once an hour.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduleRecord } from "../../src/infrastructure/schedule.repository.js";
import { WaitingRuns, type WaitingRoot } from "../../src/schedules/waiting-run.js";
import { hours, minutes, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const QUEUED = Date.parse("2026-01-05T09:05:00.000Z");
const RUN: WaitingRoot = {
  ...{ threadId: "thread-1", workflow: "report-workflow", queuedAt: new Date(QUEUED) },
};
const warn = vi.fn<(code: string, text: string, about: { executionId: string }) => void>();
const waitingOf = vi.fn<(root: object) => Promise<WaitingRoot | undefined>>();

const rowOf = (activeExecutionId: string | undefined, schedule = "five-schedule") =>
  asFixture<ScheduleRecord>({ schedule, tenantId: "acme", activeExecutionId });
const after = (span: number): Date => new Date(QUEUED + span);
const runs = () =>
  new WaitingRuns(
    asFixture<ConstructorParameters<typeof WaitingRuns>[0]>({
      roots: { waitingOf },
      log: { warn },
    }),
  );

beforeEach(() => {
  warn.mockReset();
  waitingOf.mockReset();
  waitingOf.mockResolvedValue(RUN);
});

describe("#1615: a run that waits for a worker and holds its schedule up", () => {
  it("is told with the schedule, the execution, the thread, how long it waits, and what ends it", async () => {
    await runs().look(rowOf("run-1"), after(minutes(6) + seconds(3) + 7));

    expect(waitingOf.mock.calls).toEqual([[{ tenantId: "acme", executionId: "run-1" }]]);
    expect(warn.mock.calls).toEqual([
      [
        "schedule.run-not-started",
        "five-schedule: its run run-1 has waited 363 s for a worker, and no slot starts beside it: start a worker of the build that queued it, with the workflow report-workflow, or cancel it (its thread is thread-1)",
        {
          tenantId: "acme",
          executionId: "run-1",
          attributes: {
            ...{ schedule: "five-schedule", threadId: "thread-1", workflow: "report-workflow" },
            waitedMs: 363_007,
          },
        },
      ],
    ]);
  });

  it("is told from five minutes on, and not sooner", async () => {
    await runs().look(rowOf("run-1"), after(minutes(5) - 1));
    expect(warn).not.toHaveBeenCalled();

    await runs().look(rowOf("run-1"), after(minutes(5)));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("is told again an hour later, whatever is looked at in between", async () => {
    const waiting = runs();
    for (let at: number = minutes(5); at < minutes(5) + hours(1); at += minutes(5))
      await waiting.look(rowOf("run-1"), after(at));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(waitingOf).toHaveBeenCalledTimes(1);

    await waiting.look(rowOf("run-1"), after(minutes(5) + hours(1)));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("is told at once when it is another run, or another schedule's", async () => {
    const waiting = runs();
    await waiting.look(rowOf("run-1"), after(minutes(6)));
    await waiting.look(rowOf("run-2"), after(minutes(6)));
    await waiting.look(rowOf("run-3", "ten-schedule"), after(minutes(6)));
    await waiting.look(rowOf("run-2"), after(minutes(6)));

    expect(warn.mock.calls.map(([, , { executionId }]) => executionId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
    ]);
  });

  it("asks the queue once a minute at most while there is nothing to tell", async () => {
    const waiting = runs();
    waitingOf.mockResolvedValue(undefined);
    await waiting.look(rowOf("run-1"), after(0));
    await waiting.look(rowOf("run-1"), after(minutes(1) - 1));
    expect(waitingOf).toHaveBeenCalledTimes(1);

    await waiting.look(rowOf("run-1"), after(minutes(1)));
    expect(waitingOf).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a queue that does not answer costs the line, not the look", async () => {
    const waiting = runs();
    waitingOf.mockRejectedValueOnce(new Error("the store is away"));
    await waiting.look(rowOf("run-1"), after(minutes(6)));
    expect(warn).not.toHaveBeenCalled();

    await waiting.look(rowOf("run-1"), after(minutes(7)));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a row that names no run is not looked up", async () => {
    await runs().look(rowOf(undefined), after(minutes(6)));
    expect(waitingOf).not.toHaveBeenCalled();
  });
});
