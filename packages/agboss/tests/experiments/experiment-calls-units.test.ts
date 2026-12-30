/** #1665: what `app.experiments` answers and refuses: the warnings of a creation, the status, the gate, and an app that has none. */
import { describe, expect, it, vi } from "vitest";
import type { ExperimentCommands } from "../../src/app/experiment-types.js";
import {
  experimentCommandsOf,
  forwardedCommandsOf,
  type ExperimentCallParts,
} from "../../src/application/experiment-calls.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import {
  ModelProvider,
  OpenAiCompatibleDriver,
  ModelCost,
  PromptCaching,
  RateLimitPolicy,
  Reasoning,
} from "../../src/models/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { BackupModelProvider } from "../models/providers.fixture.js";

@ModelProvider({
  name: "gated-model-provider",
  description: "A server with a limit",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://gated.test/v1" }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  rateLimitPolicy: RateLimitPolicy.of({ maxConcurrentCalls: 2 }),
})
class GatedModelProvider {}

const NOW = new Date("2026-01-02T00:00:00Z");

const recordOf = (more: object = {}) => ({
  experimentId: "e",
  workflow: "orders",
  mode: ExperimentMode.ShadowMirror,
  tenantScope: "*",
  createdAt: NOW,
  variants: [{ variantId: "v", status: "active" }],
  ...more,
});

function rig(record: object | undefined = recordOf(), more: object = {}) {
  const service = {
    create: vi.fn(() => Promise.resolve(record)),
    reweight: vi.fn(() => Promise.resolve("reweighted")),
    step: vi.fn(() => Promise.resolve("stepped")),
    promote: vi.fn(() => Promise.resolve("promoted")),
    abort: vi.fn(() => Promise.resolve("aborted")),
    abortVariant: vi.fn(() => Promise.resolve("variant aborted")),
    close: vi.fn(() => Promise.resolve("closed")),
  };
  const list = vi.fn(() => Promise.resolve([] as object[]));
  const queryBuckets = vi.fn(() =>
    Promise.resolve([{ variantId: "v", errorCodeCounts: { "not-compared:stale": 2 } }]),
  );
  const queued = [
    { experimentId: "e", variantId: "v" },
    { experimentId: "f", variantId: "v" },
  ];
  const parts = {
    service,
    infrastructure: {
      experiments: {
        find: (id: string) => Promise.resolve(id === "e" ? record : undefined),
        list,
      },
      rootQueue: { queuedOfVariants: () => Promise.resolve(queued) },
      reflectionRollups: { queryBuckets },
    },
    assembled: {
      reflection: {},
      workflows: [{ modelProviders: [GatedModelProvider, BackupModelProvider] }],
    },
    now: () => NOW,
    monitored: () => Promise.resolve({ monitor: true, runs: true }),
    ...more,
  };
  const commands = experimentCommandsOf(asFixture<ExperimentCallParts>(parts));
  return { commands, service, list, queryBuckets };
}

describe("a created experiment", () => {
  const input = (more: object = {}) =>
    asFixture<CreateExperimentInput>({
      ...{ workflow: "orders", mode: ExperimentMode.ShadowMirror, tenantScope: "*" },
      variants: [{ maxSpendUsd: 1 }],
      ...more,
    });

  it("is told of the providers that say no limit, and of no other", async () => {
    const { warnings } = await rig().commands.create(input());
    expect(warnings.slice(1)).toEqual([
      "the provider backup-model-provider has no rateLimitPolicy: a shadow gives way to live calls only after the provider refused one",
    ]);
  });

  it("is told of the older splits of its tenants, asked for by its workflow and tenant", async () => {
    const split = { mode: ExperimentMode.ProfileSplit };
    for (const tenantScope of ["*", "acme"]) {
      const { commands, list } = rig(recordOf({ ...split, tenantScope }));
      list.mockResolvedValue([recordOf({ ...split, tenantScope, experimentId: "older" })]);
      const { warnings } = await commands.create(input({ ...split, tenantScope }));
      expect(warnings[1]).toContain("experiment older is older and takes every root of orders");
      expect(list).toHaveBeenCalledExactlyOnceWith({
        ...{ workflow: "orders", statuses: ["active", "promoted"], limit: 1000 },
        tenantId: tenantScope === "*" ? undefined : "acme",
      });
    }
  });
});

describe("the status of an experiment", () => {
  it("names the roots that wait for it, and the shadows nobody compares", async () => {
    expect(await rig().commands.status("e")).toEqual({
      experiment: recordOf(),
      ...{ isStale: false, isMonitored: true },
      queued: [{ experimentId: "e", variantId: "v" }],
      notCompared: [{ variantId: "v", reason: "stale", shadows: 2 }],
    });
  });

  it("counts no such shadows of a split, nor where nothing is recorded", async () => {
    const split = rig(recordOf({ mode: ExperimentMode.ProfileSplit }));
    const unrecorded = rig(recordOf(), { assembled: { workflows: [] } });
    for (const { commands, queryBuckets } of [split, unrecorded]) {
      expect(await commands.status("e")).toHaveProperty("notCompared", undefined);
      expect(queryBuckets).not.toHaveBeenCalled();
    }
  });

  it("is refused for one that is not there", async () => {
    await expect(rig().commands.status("other")).rejects.toMatchObject({
      code: "experiment.not-found",
      message: expect.stringContaining("[experiment.not-found] no experiment other") as unknown,
    });
  });
});

describe("the gate of a pipeline", () => {
  it.each([
    ["active", "hold"],
    ["ready-to-promote", "promote"],
    ["promoted", "promote"],
    ["aborted-by-guardrail", "rollback"],
    ["aborted-by-operator", "rollback"],
  ])("of a variant that is %s says %s", async (status, verdict) => {
    const variants = [
      { variantId: "other", status: "none" },
      { variantId: "v", status },
    ];
    expect(await rig(recordOf({ variants })).commands.gate("e", "v")).toBe(verdict);
  });

  it("refuses a variant that is not there", async () => {
    await expect(rig().commands.gate("e", "w")).rejects.toMatchObject({
      code: "experiment.not-found",
      message: expect.stringContaining("[experiment.not-found] no variant w") as unknown,
    });
  });
});

describe("a change by hand", () => {
  it("is made by the service, with all it was called with", async () => {
    const { commands, service } = rig();
    expect(await commands.reweight("e", { weights: { v: 1 } })).toBe("reweighted");
    expect(service.reweight).toHaveBeenCalledExactlyOnceWith("e", { weights: { v: 1 } });
    expect(await commands.step("e", "v", 100)).toBe("stepped");
    expect(service.step).toHaveBeenCalledExactlyOnceWith("e", "v", 100);
    expect(await commands.promote("e", "v")).toBe("promoted");
    expect(service.promote).toHaveBeenCalledExactlyOnceWith("e", "v");
  });
});

describe("an end by hand", () => {
  it("is the operator's", async () => {
    const { commands, service } = rig();
    expect(await commands.abort("e")).toBe("aborted");
    expect(service.abort).toHaveBeenCalledExactlyOnceWith("e");
    expect(await commands.abortVariant("e", "v")).toBe("variant aborted");
    expect(service.abortVariant).toHaveBeenCalledExactlyOnceWith("e", "v", "operator");
    expect(await commands.close("e")).toBe("closed");
  });
});

describe("the commands of an app that is composed before its instance", () => {
  type Call = readonly [name: string, ...args: unknown[]];
  const CALLS: readonly Call[] = [
    ["create", { workflow: "orders" }],
    ["list", { workflow: "orders" }],
    ["status", "e"],
    ["reweight", "e", { v: 1 }],
    ["step", "e", "v", 100],
    ["promote", "e", "v"],
    ["abort", "e"],
    ["abortVariant", "e", "v"],
    ["close", "e"],
    ["gate", "e", "v"],
  ];
  const NAMED = CALLS.map((one) => ({ name: one[0], one }));
  const call = (commands: ExperimentCommands, [name, ...args]: Call) =>
    asFixture<Record<string, (...given: unknown[]) => Promise<unknown>>>(commands)[name]?.(...args);

  it.each(NAMED)("$name is the instance's, with all it was called with", async ({ one }) => {
    const answered = vi.fn((...args: unknown[]) => Promise.resolve(["answer", ...args]));
    const [name, ...args] = one;
    const commands = forwardedCommandsOf(() => asFixture<ExperimentCommands>({ [name]: answered }));
    expect(await call(commands, one)).toEqual(["answer", ...args]);
  });

  it.each(NAMED)("$name is refused where there is no instance", async ({ one }) => {
    await expect(
      call(
        forwardedCommandsOf(() => undefined),
        one,
      ),
    ).rejects.toMatchObject({
      code: "experiment.no-instance",
      message: expect.stringContaining(
        "this app runs a variant of an experiment: ask the instance's",
      ) as unknown,
    });
  });
});
