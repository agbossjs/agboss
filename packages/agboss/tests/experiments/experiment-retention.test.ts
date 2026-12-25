/** #1665 (Q9): the recovery sweep removes an ended experiment, and its pins with it, once its retention passed — never a running one. */
import { describe, expect } from "vitest";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { testWith } from "../../src/testing/index.js";
import { days, seconds } from "../../src/units/index.js";
import { JobSearchApplication } from "../app/fixtures/run-input.workflow.js";

const test = testWith(JobSearchApplication);

describe("retention.experiments", () => {
  test("an ended experiment goes with its pins after its retention; a running one stays", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const repository = app.resolve(ExperimentRepository);
    let ids = 0;
    const service = new ExperimentService({
      repository,
      now: () => clock.now(),
      newId: () => `exp-${String((ids += 1))}`,
      release: () => Promise.resolve(0),
      ttl: days(7),
    });
    const input = {
      name: "models",
      workflow: "search",
      tenantScope: "*",
      mode: ExperimentMode.ProfileSplit,
      control: { profile: "base" },
      variants: [{ variantId: "terse", profile: "terse", weightBps: 1_000 }],
    } as const;
    const ended = await service.create(input);
    const running = await service.create(input);
    const pinKey = {
      tenantId: "default",
      experimentId: ended.experimentId,
      kind: "thread",
      subjectKey: "t1",
    } as const;
    const pin = { ...pinKey, variantId: "terse", threadId: "t1", createdAt: clock.now() };
    const kept = await repository.pin(pin, { rootExecutionId: "tree-1", threadId: "t1" });
    expect(kept.kind).toBe("pinned");
    await service.abort(ended.experimentId);

    await clock.advance(days(6));
    await clock.advance(seconds(31));
    expect(await repository.find(ended.experimentId)).toMatchObject({ status: "aborted" });

    await clock.advance(days(2));
    // the sweep is a background loop: it catches up with the clock's jump look by look
    await expect
      .poll(async () => {
        await clock.advance(seconds(31));
        return repository.find(ended.experimentId);
      })
      .toBeUndefined();
    expect(await repository.findPin(pinKey)).toBeUndefined();
    expect(await repository.find(running.experimentId)).toMatchObject({ status: "active" });
  });
});
