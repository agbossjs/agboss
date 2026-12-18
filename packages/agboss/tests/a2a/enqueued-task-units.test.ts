/** #1614 AC2: the task of an A2A message is queued as a root; a resend that finds its id kept queued nothing new and is no error. */
import { describe, expect, it, vi } from "vitest";
import { enqueuedTask } from "../../src/a2a/server/a2a-enqueued-task.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";

const skill = { start: class Start {} };

describe("#1614 AC2: an A2A task queued as a root", () => {
  it("AC2: queues the skill's start with the message's input and the call's options", async () => {
    const enqueue = vi.fn(() => Promise.resolve());
    const options = { threadId: "th-1" };

    await enqueuedTask({ enqueue } as never, { skill: skill as never, input: { a: 1 } }, options);

    expect(enqueue).toHaveBeenCalledWith(skill.start, { a: 1 }, options);
  });

  it("AC2: a resend whose root was queued already (its id kept) is no error", async () => {
    const enqueue = vi.fn(() =>
      Promise.reject(new ExecutionError.DuplicateExecutionId({ generator: "Ids" })),
    );

    await expect(
      enqueuedTask({ enqueue } as never, { skill: skill as never, input: {} }, {}),
    ).resolves.toBeUndefined();
  });

  it("AC2: any other refusal of the enqueue is the caller's", async () => {
    const refusal = new Error("the input is not the start's");
    const enqueue = vi.fn(() => Promise.reject(refusal));

    await expect(
      enqueuedTask({ enqueue } as never, { skill: skill as never, input: {} }, {}),
    ).rejects.toBe(refusal);
  });
});
