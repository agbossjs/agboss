/** #1318c: what `@Application({ executionLimits })` leaves of the instance's limits. */
import { describe, expect, it } from "vitest";
import { limitFieldsOf } from "../../src/application/limit-fields.js";
import type { ApplicationOptions } from "../../src/application/application.js";
import { hours, seconds } from "../../src/units/index.js";

const options = (rest: Partial<ApplicationOptions>) => rest as ApplicationOptions;

describe("limitFieldsOf", () => {
  it("defaults: a stop waits 25 s, an undo 15 s, a look for its erasures 10 s, a retried erasure 6 hours, steps are not capped, a tree is held at its third takeover", () => {
    expect(limitFieldsOf(options({}))).toStrictEqual({
      shutdownTimeout: seconds(25),
      compensationTimeout: seconds(15),
      erasureLookTimeout: seconds(10),
      maxErasureRetryPause: hours(6),
      maxTakeovers: 3,
    });
  });

  it("takes each limit from executionLimits, a cap only when set", () => {
    expect(
      limitFieldsOf(
        options({
          executionLimits: {
            shutdownTimeout: seconds(5),
            compensationTimeout: seconds(2),
            erasureLookTimeout: seconds(3),
            maxErasureRetryPause: hours(1),
            maxConcurrentSteps: 3,
            maxAnswerTakes: 4,
          },
        }),
      ),
    ).toEqual({
      shutdownTimeout: seconds(5),
      compensationTimeout: seconds(2),
      erasureLookTimeout: seconds(3),
      maxErasureRetryPause: hours(1),
      maxConcurrentSteps: 3,
      maxTakeovers: 3,
      maxAnswerTakes: 4,
    });
  });

  it("the takeovers without progress (#1878): the application's own limit, or none with false", () => {
    expect(limitFieldsOf(options({ recovery: {} })).maxTakeovers).toBe(3);
    expect(limitFieldsOf(options({ recovery: { maxTakeovers: 1 } })).maxTakeovers).toBe(1);
    expect(limitFieldsOf(options({ recovery: { maxTakeovers: false } }))).not.toHaveProperty(
      "maxTakeovers",
    );
  });
});
