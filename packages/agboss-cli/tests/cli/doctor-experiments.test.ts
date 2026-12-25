/** #1665 (r4 answer 5): `agboss doctor` names the variant whose roots no worker takes. */
import { describe, expect, it } from "vitest";
import { waitingFor, waitingVariants } from "../../src/doctor-experiments.js";

type Experiments = Parameters<typeof waitingVariants>[0];
type Report = Awaited<ReturnType<Experiments["status"]>>;
type Waiting = Report["queued"][number];

const NOW = Date.parse("2026-12-24T12:00:00Z");
const waiting = (more: Partial<Waiting>): Waiting => ({
  ...{ experimentId: "e-1", variantId: "v1", targetBuildId: undefined, targetProfile: "economy" },
  ...{ isShadowDryRun: false, queued: 3, oldestQueuedAt: new Date(NOW - 120_000) },
  ...more,
});

const experiment: Report["experiment"] = {
  ...{ experimentId: "e-1", version: 1, name: "cheaper", workflow: "support", tenantScope: "*" },
  ...{ mode: "profile-split", stickyBy: "thread", status: "active", variants: [], ring: [] },
} as never;

/** The experiments of an application whose one open experiment has these roots waiting. */
const having = (queued: readonly Waiting[], isMonitored = true) => {
  const asked: unknown[] = [];
  const experiments: Experiments = {
    list: (query) => {
      asked.push(query);
      return Promise.resolve([experiment]);
    },
    status: () => Promise.resolve({ experiment, isStale: false, isMonitored, queued }),
  };
  return { asked, experiments };
};

describe("waitingVariants", () => {
  it("names the variant, its profile or build, and what to do; only open experiments are read", async () => {
    const { asked, experiments } = having([
      waiting({}),
      waiting({
        ...{ variantId: "v2", targetProfile: undefined, targetBuildId: "b-2" },
        ...{ isShadowDryRun: true, queued: 1 },
      }),
    ]);

    expect(await waitingVariants(experiments, NOW)).toEqual([
      {
        check: "experiments",
        level: "warn",
        code: "experiment.variant-waiting",
        message:
          "3 roots of variant v1 (experiment e-1) wait since 2026-12-24T11:58:00.000Z for a worker with profile economy",
        fix: "start a worker with profile economy, or agboss experiments abort --id e-1 --variant v1 --yes",
      },
      expect.objectContaining({
        message:
          "1 shadows of variant v2 (experiment e-1) wait since 2026-12-24T11:58:00.000Z for a worker with build b-2",
      }),
    ]);
    expect(asked).toEqual([{ statuses: ["active", "promoted"], limit: 1000 }]);
  });

  it("leaves out what waits for less than two minutes", async () => {
    const { experiments } = having([waiting({ oldestQueuedAt: new Date(NOW - 119_999) })]);
    expect(await waitingVariants(experiments, NOW)).toEqual([]);
  });

  it("names an open experiment nobody monitors", async () => {
    const { experiments } = having([], false);
    expect(await waitingVariants(experiments, NOW)).toEqual([
      expect.objectContaining({
        code: "experiment.unmonitored",
        message: expect.stringContaining("no instance monitors experiment e-1") as string,
      }),
    ]);
  });
});

describe("waitingFor", () => {
  it("says since when nobody took the first of a variant's queue, and how to end it once that is long", () => {
    const since = "queued, no worker has taken the first since";
    expect(waitingFor(waiting({}), NOW)).toBe(
      `v1: 3 roots ${since} 2026-12-24T11:58:00.000Z; if none will, end the variant: agboss experiments abort --id e-1 --variant v1 --yes`,
    );
    const young = { isShadowDryRun: true, oldestQueuedAt: new Date(NOW - 119_999) };
    expect(waitingFor(waiting(young), NOW)).toBe(`v1: 3 shadows ${since} 2026-12-24T11:58:00.001Z`);
  });
});
