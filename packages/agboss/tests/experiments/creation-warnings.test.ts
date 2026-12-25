/** #1665 (M8, r3 answer 6, minor points): what whoever creates an experiment is warned of. */
import { describe, expect, it } from "vitest";
import { creationWarningsOf } from "../../src/experiments/creation-warnings.js";
import { UNMONITORED } from "../../src/experiments/monitored.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { days, hours } from "../../src/units/index.js";

const input = (over: Partial<CreateExperimentInput> = {}): CreateExperimentInput => ({
  name: "models",
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.ShadowMirror,
  control: { profile: "base" },
  variants: [{ variantId: "a", profile: "a", weightBps: 100, maxSpendUsd: 5 }],
  ...over,
});
const watched = { monitor: true, runs: true };
const none = { ungatedProviders: [], monitored: watched };

describe("creationWarningsOf", () => {
  it("always says that only queued roots take part", () => {
    expect(creationWarningsOf(input(), none)).toEqual([
      "only roots queued with app.enqueue are mirrored: a direct app.execute stays on control and is in no arm",
    ]);
    expect(creationWarningsOf(input({ mode: ExperimentMode.ProfileSplit }), none)).toEqual([
      "only roots queued with app.enqueue are routed: a direct app.execute stays on control and is in no arm",
    ]);
  });

  it("warns of a variant with no spend cap, unless the experiment has one for all", () => {
    const variants = [
      { variantId: "a", profile: "a", weightBps: 100, maxSpendUsd: 5 },
      { variantId: "b", profile: "b", weightBps: 100 },
    ];

    expect(creationWarningsOf(input({ variants }), none)[1]).toMatch(/shadows are paid for/);
    expect(
      creationWarningsOf(input({ variants, mode: ExperimentMode.BuildSplit }), none)[1],
    ).toMatch(/no spend rolls it back/);
    expect(
      creationWarningsOf(input({ variants, guardrails: { maxSpendUsdPerVariant: 1 } }), none),
    ).toHaveLength(1);
  });

  it("M8: names each provider with no rateLimitPolicy behind a mirrored workflow; a split shares its limits like any run", () => {
    const facts = { ungatedProviders: ["openai", "local"], monitored: watched };

    const warnings = creationWarningsOf(input(), facts);

    expect(warnings.slice(1).map((one) => /the provider (\w+)/.exec(one)?.[1])).toEqual([
      "openai",
      "local",
    ]);
    expect(creationWarningsOf(input({ mode: ExperimentMode.ProfileSplit }), facts)).toHaveLength(1);
  });

  it("says that nothing acts by itself while no monitor runs, and advises no cap a split may not have", () => {
    const variants = [{ variantId: "a", profile: "a", weightBps: 100 }];
    const alone = { ungatedProviders: [], monitored: UNMONITORED };
    const split = creationWarningsOf(input({ variants, mode: ExperimentMode.ProfileSplit }), alone);
    expect(split.slice(1)).toEqual([expect.stringContaining("no instance runs the monitor")]);
    expect(creationWarningsOf(input({ variants }), alone).slice(1)).toEqual([
      expect.stringContaining("no instance runs the monitor"),
      expect.stringContaining("shadows are paid for"),
    ]);
  });

  it("says what a monitor without rollups does not see, and that a day's rollups are judged once a day", () => {
    const facts = (over: object) => ({ ...none, monitored: { ...watched, ...over } });
    const { ProfileSplit: mode } = ExperimentMode;

    expect(creationWarningsOf(input({ mode }), facts({ runs: false })).slice(1)).toEqual([
      expect.stringContaining("sees nothing of how runs go"),
    ]);
    expect(creationWarningsOf(input({ mode }), facts({ bucketWidthMs: days(1) })).slice(1)).toEqual(
      [expect.stringContaining("once a day")],
    );
    expect(creationWarningsOf(input({ mode }), facts({ bucketWidthMs: hours(1) }))).toHaveLength(1);
  });

  it("says up to where a latency that is asked for can be compared", () => {
    const { ProfileSplit: mode } = ExperimentMode;
    const told = [expect.stringContaining("told apart up to 24 hours")];
    for (const over of [
      { guardrails: { maxP95ExecutionLatencyFactor: 1.5 } },
      { criteria: { objective: "latency" } },
    ] as const)
      expect(creationWarningsOf(input({ mode, ...over }), none).slice(1)).toEqual(told);
    expect(creationWarningsOf(input({ mode, criteria: { objective: "cost" } }), none)).toHaveLength(
      1,
    );
  });

  it.each([
    ["owner", 2],
    ["tenant", 2],
    ["thread", 1],
    ["execution", 1],
  ] as const)("sticky by %s: %s warnings", (stickyBy, count) => {
    expect(creationWarningsOf(input({ stickyBy }), none)).toHaveLength(count);
  });
});
