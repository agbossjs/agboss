import { vi } from "vitest";
import { progressOf } from "../../src/app/erase-report.js";
import { ErasureStatus } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { until } from "./until.js";

/** The most seconds a request is given: more than any drain a test asks for, and the lease it waits for its holders. */
const MOST_SECONDS = 900;

/**
 * `app.eraseData`, with the test's clock moved until it answers: a request that marked a tree completes one lease after its
 * last mark, and a test's time stands still unless somebody moves it.
 */
export async function erasedOn(
  app: Pick<TestApp, "clock" | "eraseData">,
  ...asked: Parameters<TestApp["eraseData"]>
): ReturnType<TestApp["eraseData"]> {
  return completedOn(app, app.eraseData(...asked));
}

/** `answer`, with the clock moved until it is there. */
async function completedOn<T>(app: Pick<TestApp, "clock">, answer: Promise<T>): Promise<T> {
  const at = { isOver: false };
  const over = (): void => {
    at.isOver = true;
  };
  void answer.then(over, over);
  await app.clock.advance("0s");
  for (let second = 0; second < MOST_SECONDS && !at.isOver; second += 1)
    await app.clock.advance("1s");
  return answer;
}

/**
 * `app.eraseData` once it has marked and erased everything and only waits for the holders, with the time where it was: what
 * a call that is stalled for less than its own timeout meets. `completed` moves the clock until the request answers.
 */
export async function erasedWhileAtWork(
  app: Pick<TestApp, "clock" | "eraseData" | "resolve">,
  ...asked: Parameters<TestApp["eraseData"]>
): Promise<{ readonly completed: () => ReturnType<TestApp["eraseData"]> }> {
  const sleeping = vi.spyOn(app.clock, "sleep");
  const answer = app.eraseData(...asked);
  answer.catch(() => undefined);
  await until(
    () => sleeping.mock.calls.some(([delay]) => delay === seconds(1)),
    "the erasure waits for its holders",
  );
  sleeping.mockRestore();
  const [job] = await app.resolve(ExecutionLeaseRepository).unfinishedErasures(1);
  // a wait before the marks would be the drain's: nothing is erased then
  if (job?.status !== ErasureStatus.Erasing || progressOf(job.state).markedAt === undefined)
    throw new Error("the erasure waited before it had marked its trees");
  return { completed: () => completedOn(app, answer) };
}
