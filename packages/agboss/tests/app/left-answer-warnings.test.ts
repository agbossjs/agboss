import { describe, expect, it, vi } from "vitest";
import { LeftAnswerWarnings } from "../../src/app/left-answer-warnings.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, minutes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

/** #1614: an answer that waits for a build that can use it is told again every hour, and what is remembered of it is bounded. */
function told() {
  const clock = new VirtualClock();
  const warn = vi.fn();
  const first = vi.fn();
  const warnings = new LeftAnswerWarnings(asFixture<FrameworkLog>({ warn }), clock, first);
  const resolvedAt = new Date("2026-01-05T11:00:00.000Z");
  const tell = (id: string): void => {
    warnings.tell({ ...pauseOf(id, `run-1:s:1:${id}`), resolvedAt }, "waits");
  };
  return { clock, warn, first, warnings, tell };
}

describe("#1614 the warnings of an answer left to another build", () => {
  it("one per pause and hour, with since when; counted once", async () => {
    const { clock, warn, first, tell } = told();
    tell("p-1");
    await clock.advance(minutes(59));
    tell("p-1");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "recovery.incompatible",
      expect.stringMatching(/execution run-1, recorded at 2026-01-05T11:00:00\.000Z, waits$/u),
      { executionId: "run-1", tenantId: "default" },
    );

    await clock.advance(minutes(1));
    tell("p-1");
    tell("p-2");
    expect(warn).toHaveBeenCalledTimes(3);
    expect(first).toHaveBeenCalledTimes(2);
  });

  it("a pause that ended is forgotten, and one nobody looked at for two hours", async () => {
    const { clock, first, warnings, tell } = told();
    tell("p-1");
    warnings.forget("p-1");
    tell("p-1");
    expect(first).toHaveBeenCalledTimes(2);

    await clock.advance(hours(2));
    tell("p-2");
    tell("p-1");
    expect(first).toHaveBeenCalledTimes(4);
  });

  it("past ten thousand pauses the one told longest ago is forgotten, the others are not", () => {
    const { warn, tell } = told();
    for (let index = 0; index <= 10_000; index += 1) tell(`p-${String(index)}`);
    warn.mockClear();

    tell("p-10000");
    tell("p-2");
    expect(warn).not.toHaveBeenCalled();
    tell("p-0");
    expect(warn).toHaveBeenCalledOnce();
  });
});
