import { describe, expect, it, vi } from "vitest";
import { observeEnded } from "../../src/app/ended-expectations.js";
import { inShadowRun } from "../../src/experiments/shadow-run.js";
import { startTexts } from "../../src/tracing/span-values.js";

const run = { experimentId: "e-1", variantId: "v-1" };

describe("#1665: what the framework records of a shadow", () => {
  it("its first span says it is one, and of which variant; a live run's and a later span say nothing", () => {
    const start = { input: "x", metadata: undefined, tags: undefined };
    const trace = { threadId: "t", tenantId: "acme", runId: "r" };
    const live = {
      "input.value": "x",
      "session.id": "t",
      "agboss.tenant.id": "acme",
      "agboss.run.id": "r",
    };
    expect(startTexts(start, trace)).toEqual(live);
    expect(inShadowRun(run, () => startTexts(start, trace))).toEqual({
      ...live,
      "agboss.is_shadow": "true",
      "agboss.experiment.id": "e-1",
      "agboss.experiment.variant": "v-1",
    });
    expect(inShadowRun(run, () => startTexts(start, undefined))).toEqual({ "input.value": "x" });
  });

  it("its figures never join what live executions are held to", async () => {
    const record = vi.fn();
    const deps = { expectations: { record, softLimitsOf: () => undefined } } as never;
    const ended = { sample: {}, history: undefined } as never;
    await inShadowRun(run, () => observeEnded(deps, {} as never, ended));
    expect(record).not.toHaveBeenCalled();
    await observeEnded(deps, {} as never, ended);
    expect(record).toHaveBeenCalledTimes(1);
  });
});
