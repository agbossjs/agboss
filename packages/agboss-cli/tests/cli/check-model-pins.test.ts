/**
 * #1461, decisions 63 and 67: `[model.unpinned-alias]` — which triggers refuse a model named by an alias and which
 * warn of it, that a fallback hop counts, that `models.allowUnpinnedAliases` lets a named one through, and which
 * profiles are read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProvider, OpenAiCompatibleDriver } from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";
import { ProfileError, ProfileErrorReason, type AssembledApplication } from "@agboss/core/internal";
import type { GateCheckTarget } from "../../src/cli/gate-check.js";
import type { GatesPolicy, Trigger } from "../../src/cli/gates-policy.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const mocks = {
  loadCliApplication: vi.fn(),
  assembleApplication: vi.fn(),
};
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: (...args: unknown[]) => mocks.loadCliApplication(...args) as unknown,
  assembleApplication: (...args: unknown[]) => mocks.assembleApplication(...args) as unknown,
}));

const { arePinsEnforced, MODEL_PINS_CHECK, pinWarningsOf, unpinnedAliasMessagesOf } =
  await import("../../src/cli/check-model-pins.js");

const PINNED = "vendor/m-2025-01-31";
const common = {
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  driver: OpenAiCompatibleDriver({ baseUrl: "http://x.test/v1" }),
};
@ModelProvider({ ...common, name: "backup", models: { default: "backup/fast" } })
class Backup {}
@ModelProvider({ ...common, name: "main", models: { default: PINNED }, fallback: Backup })
class Main {}

/** The application under `profile`, with one agent on `model` of the provider `main`. */
const applicationOf = (
  model: string,
  { profile, modelProviders = [] }: { profile?: string; modelProviders?: readonly unknown[] } = {},
) =>
  asFixture<AssembledApplication>({
    profileSelection: profile,
    workflows: [
      {
        config: {
          name: "desk",
          defaults: { models: { maxTokens: 100 }, tools: {} },
          agents: { clerk: { model, modelProvider: "main" } },
        },
        routers: [],
        prompts: {},
        graph: { nodes: new Map() },
        modelProviders,
      },
    ],
  });
const policyOf = (parts: Record<string, unknown>): GatesPolicy => asFixture<GatesPolicy>(parts);
const allowing = (model: string) => ({
  models: { allowUnpinnedAliases: [{ model, reason: "the vendor has no dated name" }] },
});

const said: string[] = [];
const targetOf = (parts: {
  assembled: AssembledApplication;
  trigger: Trigger;
  policy?: GatesPolicy;
}): GateCheckTarget =>
  asFixture<GateCheckTarget>({
    file: "src/app.ts",
    context: { values: {}, say: (line: string) => said.push(line) },
    ...parts,
  });

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.loadCliApplication.mockResolvedValue({ path: { shown: "src/app.ts" } });
});

describe("where an alias fails the gate", () => {
  it.each([
    ["protected", true],
    ["release", true],
    ["pull-request", false],
    ["schedule", false],
    ["model-switch", false],
  ] as const)("%s, with a gates.yaml: %s; without one: never", (trigger, isEnforced) => {
    expect(arePinsEnforced({ trigger, policy: policyOf({}) })).toBe(isEnforced);
    expect(arePinsEnforced({ trigger, policy: policyOf({ gates: {} }) })).toBe(isEnforced);
    expect(arePinsEnforced({ trigger, policy: undefined })).toBe(false);
  });

  it.each(["pull-request", "schedule", "model-switch"] as const)(
    "%s too, where it attests: what is signed names no alias",
    (trigger) => {
      const attesting = (attest: string[]) => policyOf({ gates: { [trigger]: { attest } } });

      expect(arePinsEnforced({ trigger, policy: attesting(["prod"]) })).toBe(true);
      expect(arePinsEnforced({ trigger, policy: attesting([]) })).toBe(true);
      expect(arePinsEnforced({ trigger, policy: policyOf({ gates: { [trigger]: {} } }) })).toBe(
        false,
      );
    },
  );
});

describe("what is an alias", () => {
  it("is a slot's model with no date or version in its name; a dated one is none", () => {
    expect(unpinnedAliasMessagesOf([applicationOf(PINNED)], undefined)).toEqual([]);
    expect(unpinnedAliasMessagesOf([applicationOf("vendor/fast")], undefined)).toEqual([
      "vendor/fast is an alias: the provider can change the model it names (dev: desk/agent:clerk) — name a dated or versioned model, set the slot's modelSnapshot in the profile, or allow it with a reason under models.allowUnpinnedAliases in gates.yaml",
    ]);
  });

  it("is a fallback hop's model too, under the slot and the provider that would serve it", () => {
    const [message, ...rest] = unpinnedAliasMessagesOf(
      [applicationOf(PINNED, { modelProviders: [Main, Backup] })],
      undefined,
    );

    expect(rest).toEqual([]);
    expect(message).toContain("backup/fast is an alias");
    expect(message).toContain("(dev: desk/agent:clerk fallback backup)");
    expect(message).toContain("name a dated or versioned model for the hop, or allow it");
    expect(message).not.toContain("modelSnapshot");
  });

  it("a name both a slot and a hop use: the slot's modelSnapshot is no way out for the hop", () => {
    const [message] = unpinnedAliasMessagesOf(
      [applicationOf("backup/fast"), applicationOf(PINNED, { modelProviders: [Main, Backup] })],
      undefined,
    );

    expect(message).toContain(
      "set the slot's modelSnapshot in the profile (a fallback hop has none)",
    );
  });

  it("is read of a decision model that has no maxTokens: a pull request warns, protected refuses", async () => {
    const assembled = asFixture<AssembledApplication>({
      workflows: [
        {
          config: { name: "desk", defaults: { models: {}, tools: {} }, agents: {} },
          routers: [{ name: "triage", model: "vendor/decide", modelProvider: "main" }],
          prompts: {},
          graph: { nodes: new Map() },
          modelProviders: [],
        },
      ],
    });

    expect(pinWarningsOf({ assembled, trigger: "pull-request", policy: undefined })[0]).toContain(
      "vendor/decide is an alias",
    );
    const target = targetOf({ assembled, trigger: "protected", policy: policyOf({}) });
    expect(await MODEL_PINS_CHECK.run(target)).toHaveLength(1);
  });

  it("is said once per model, with every profile and place that uses it", () => {
    const messages = unpinnedAliasMessagesOf(
      [applicationOf("vendor/fast"), applicationOf("vendor/fast", { profile: "prod" })],
      undefined,
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("(dev: desk/agent:clerk; prod: desk/agent:clerk)");
  });

  it("is let through by an exemption that names it, and by no other", () => {
    const fast = [applicationOf("vendor/fast")];

    expect(unpinnedAliasMessagesOf(fast, policyOf(allowing("vendor/fast")))).toEqual([]);
    expect(unpinnedAliasMessagesOf(fast, policyOf(allowing("vendor/other")))).toHaveLength(1);
    expect(unpinnedAliasMessagesOf(fast, policyOf({ models: {} }))).toHaveLength(1);
  });
});

describe("the warning", () => {
  it("is given on a trigger that does not refuse, and without a policy; a trigger that refuses gives none", () => {
    const assembled = applicationOf("vendor/fast");
    const policy = policyOf({});

    const [warning] = pinWarningsOf({ assembled, trigger: "pull-request", policy });

    expect(warning).toMatch(/^\[model\.unpinned-alias\] vendor\/fast is an alias/);
    expect(pinWarningsOf({ assembled, trigger: "release", policy: undefined })).toHaveLength(1);
    expect(pinWarningsOf({ assembled, trigger: "release", policy })).toEqual([]);
  });
});

describe("the check", () => {
  it("fails the models stage on the active profile when the trigger attests none", async () => {
    const target = targetOf({
      assembled: applicationOf("vendor/fast"),
      trigger: "protected",
      policy: policyOf({ gates: { protected: {} } }),
    });

    expect(MODEL_PINS_CHECK).toMatchObject({ name: "model-pins", stage: "models" });
    expect(await MODEL_PINS_CHECK.run(target)).toEqual([
      {
        file: "src/app.ts",
        code: "model.unpinned-alias",
        message: expect.stringContaining("(dev: desk/agent:clerk)") as string,
      },
    ]);
    expect(
      await MODEL_PINS_CHECK.run(
        targetOf({
          assembled: applicationOf("vendor/fast"),
          trigger: "protected",
          policy: policyOf({ gates: {} }),
        }),
      ),
    ).toHaveLength(1);
    expect(
      await MODEL_PINS_CHECK.run(
        targetOf({ assembled: applicationOf("vendor/fast"), trigger: "protected" }),
      ),
    ).toHaveLength(1);
    expect(mocks.loadCliApplication).not.toHaveBeenCalled();
  });

  it("reads each profile the trigger attests, once, the active one as it is assembled", async () => {
    mocks.assembleApplication.mockImplementation((_context, _loaded, profile: string) =>
      Promise.resolve(applicationOf(`vendor/${profile}`, { profile })),
    );
    const target = targetOf({
      assembled: applicationOf("vendor/staging", { profile: "staging" }),
      trigger: "release",
      policy: policyOf({ gates: { release: { attest: ["staging", "prod", "prod"] } } }),
    });

    const problems = await MODEL_PINS_CHECK.run(target);

    expect(problems.map((one) => one.message.split(" ")[0])).toEqual([
      "vendor/staging",
      "vendor/prod",
    ]);
    expect(mocks.assembleApplication).toHaveBeenCalledTimes(1);
    expect(mocks.assembleApplication.mock.calls[0]?.slice(2)).toEqual([
      "prod",
      { withoutSecrets: true },
    ]);
    expect(said).toEqual([]);
  });

  it("fails for an attested profile it could not read, with the cause, and still checks the others", async () => {
    mocks.assembleApplication.mockImplementation((_context, _loaded, profile: string) =>
      profile === "prod"
        ? Promise.reject(
            new ProfileError({ reason: ProfileErrorReason.Unknown, message: "no such profile" }),
          )
        : Promise.resolve(applicationOf("vendor/fast", { profile })),
    );
    const target = targetOf({
      assembled: applicationOf(PINNED),
      trigger: "release",
      policy: policyOf({ gates: { release: { attest: ["prod", "staging"] } } }),
    });

    const problems = await MODEL_PINS_CHECK.run(target);

    expect(problems.map((one) => one.message)).toEqual([
      "the models of profile prod cannot be read, it does not assemble: no such profile",
      expect.stringMatching(/^vendor\/fast is an alias/) as string,
    ]);
    expect(said).toEqual([]);
  });
});
