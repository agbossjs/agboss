/**
 * #1462: a pause target's hooks and its channel selector run against the cascade's timeout (the selector's own
 * `timeout` over it): past it the call fails as `StepError.CodeTimeout`. The shard `assembly-bounds` mutates `pause-code.ts`.
 */
import { describe, expect, it } from "vitest";
import { hookOf, selectOf } from "../../src/components/pause-code.js";
import type { Class } from "../../src/components/injection.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { ChannelSelector, ExternalTask, PauseRespondent } from "../../src/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { days, seconds } from "../../src/units/index.js";
import { PurchaseQuestionDto, SpendingLimitAnswerDto } from "../flow/fixtures/questions.fixture.js";

const untypedTask = ExternalTask as (options: object) => (cls: Class) => Class;
const untypedSelector = ChannelSelector as (options: object) => (cls: Class) => Class;

const hung = (): Promise<never> => new Promise<never>(() => undefined);

const Task = untypedTask({
  name: "paused-external-task",
  description: "d",
  respondent: PauseRespondent.Owner,
  timeout: days(1),
  input: PurchaseQuestionDto,
  output: SpendingLimitAnswerDto,
})(
  class PausedTask {
    assign(): Promise<string[]> {
      return Promise.resolve(["ann"]);
    }
    resolveTimeout(): Promise<never> {
      return hung();
    }
  },
) as new () => object;

class Channel {
  readonly mark = "channel";
}

const Selector = (timeout?: number) =>
  untypedSelector({
    name: "pick-channel-selector",
    target: Task,
    ...(timeout === undefined ? {} : { timeout }),
  })(
    class Picker {
      selectChannel(): Promise<Class> {
        return hung();
      }
    },
  );

describe("#1462: hookOf", () => {
  it("is none for a hook the target does not have, and gives the hook's result in time", async () => {
    const clock = new VirtualClock();
    const bound = { timeout: seconds(5), clock };

    expect(hookOf(Task, new Task(), "onExpired", bound)).toBeUndefined();
    await expect(hookOf(Task, new Task(), "assign", bound)?.(undefined as never)).resolves.toEqual([
      "ann",
    ]);
  });

  it("fails a hook that hangs as a pause-hook CodeTimeout at the cascade's timeout", async () => {
    const clock = new VirtualClock();
    const pending = hookOf(Task, new Task(), "resolveTimeout", { timeout: seconds(5), clock })?.(
      undefined as never,
    );

    // the rejection is handled when the clock has moved: mark it handled meanwhile
    void pending?.catch(() => undefined);

    await clock.advance(seconds(6));

    await expect(pending).rejects.toBeInstanceOf(StepError.CodeTimeout);
    await expect(pending).rejects.toMatchObject({
      codeName: "paused-external-task",
      codeKind: "pause-hook",
      timeout: seconds(5),
    });
  });
});

describe("#1462: selectOf", () => {
  it("cuts a selector that hangs at the cascade's timeout, and at its own when it declares one", async () => {
    const clock = new VirtualClock();
    const cascaded = Selector();
    const own = Selector(seconds(2));
    const bound = { timeout: seconds(30), clock };
    const slow = selectOf(
      cascaded,
      (cls) => new (cls as new () => object)(),
      bound,
    )(undefined as never);
    const quick = selectOf(
      own,
      (cls) => new (cls as new () => object)(),
      bound,
    )(undefined as never);

    // the rejection is handled when the clock has moved: mark it handled meanwhile
    void Promise.allSettled([quick, slow]);

    await clock.advance(seconds(3));
    await expect(quick).rejects.toMatchObject({
      codeKind: "channel-selector",
      timeout: seconds(2),
    });
    await clock.advance(seconds(30));
    await expect(slow).rejects.toMatchObject({
      codeKind: "channel-selector",
      timeout: seconds(30),
    });
  });

  it("gives the channel a selector picks in time", async () => {
    const picker = untypedSelector({ name: "fast-channel-selector", target: Task })(
      class Fast {
        selectChannel(): Class {
          return Channel;
        }
      },
    );

    await expect(
      selectOf(picker, (cls) => new (cls as new () => object)(), {})(undefined as never),
    ).resolves.toBe(Channel);
  });
});
