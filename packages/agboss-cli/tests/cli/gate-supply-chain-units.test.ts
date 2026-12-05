/**
 * #1485, decision 66: the `supply-chain` stage of `gate run protected|release` — which registry the attestations are asked of,
 * which ports it uses, what it says of each package and what the stage reports. The verification itself is given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { DEFAULT_REGISTRY } from "../../src/supply-chain/verify-package.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    supplyChainOf: vi.fn(),
    networkPorts: vi.fn(),
    rootOf: vi.fn(),
    applicationPathOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/supply-chain/stage.js", () => ({ supplyChainOf: lazy("supplyChainOf") }));
vi.mock("../../src/supply-chain/network-ports.js", () => ({ networkPorts: lazy("networkPorts") }));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ rootOf: lazy("rootOf") }));
vi.mock("../../src/cli/application-path.js", () => ({
  applicationPathOf: lazy("applicationPathOf"),
}));

const { supplyChainStage } = await import("../../src/cli/gate-supply-chain.js");

const said: string[] = [];
const contextOf = (
  parts: { env?: object; trustedEnv?: object; supplyChain?: unknown } = {},
): CommandContext =>
  asFixture<CommandContext>({
    command: "gate",
    values: {},
    positionals: [],
    io: { cwd: "/p", env: { npm_config_registry: "https://process.example/" }, ...parts },
    say: (line: string) => said.push(line),
  });
const policyOf = (parts: object = {}): GatesPolicy => asFixture<GatesPolicy>(parts);
const verified = (parts: { problems?: unknown[]; packages?: Record<string, unknown> } = {}) => ({
  problems: parts.problems ?? [],
  provenance: { packages: parts.packages ?? {} },
});

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.rootOf.mockReturnValue("/p");
  mocks.applicationPathOf.mockReturnValue({ file: "/p/src/app.ts" });
  mocks.networkPorts.mockReturnValue({ ports: "network" });
  mocks.supplyChainOf.mockResolvedValue(verified());
});

describe("the registry the attestations are asked of", () => {
  const registryUnder = async (named: unknown) => {
    mocks.supplyChainOf.mockClear();
    await supplyChainStage(contextOf({ trustedEnv: { npm_config_registry: named } }), policyOf());
    return (mocks.supplyChainOf.mock.calls[0]?.[0] as { registry: string }).registry;
  };

  it("is npm's, or the one the trusted environment names, over https only", async () => {
    expect(await registryUnder("https://registry.example/npm/")).toBe(
      "https://registry.example/npm/",
    );
    for (const named of [
      "http://registry.example/",
      "ftp://x",
      "not a url",
      "",
      undefined,
      "javascript:alert(1)",
    ])
      expect(await registryUnder(named), String(named)).toBe(DEFAULT_REGISTRY);
  });

  it("is read from the trusted environment, not the process's own", async () => {
    await supplyChainStage(contextOf({ trustedEnv: {} }), policyOf());
    await supplyChainStage(contextOf(), policyOf());

    expect(
      mocks.supplyChainOf.mock.calls.map((call) => (call[0] as { registry: string }).registry),
    ).toEqual([DEFAULT_REGISTRY, "https://process.example/"]);
  });
});

describe("the supply-chain stage", () => {
  it("verifies the lockfile of the project at the root of the application, with the exceptions the policy signed", async () => {
    await supplyChainStage(
      contextOf(),
      policyOf({ supplyChain: { allowUnverifiedPackages: ["left-pad"] } }),
    );
    await supplyChainStage(contextOf(), policyOf());
    await supplyChainStage(contextOf(), policyOf({ supplyChain: {} }));

    expect(
      mocks.supplyChainOf.mock.calls.map((call) => (call[0] as { allowed: unknown }).allowed),
    ).toEqual([["left-pad"], [], []]);
    expect(mocks.supplyChainOf.mock.calls[0]?.[0]).toMatchObject({ root: "/p" });
    expect(mocks.rootOf).toHaveBeenCalledWith(expect.anything(), "/p/src/app.ts");
  });

  it("asks the network for what it needs, except where a test gave its own ports", async () => {
    const given = { ports: "injected" };

    await supplyChainStage(contextOf(), policyOf());
    await supplyChainStage(contextOf({ supplyChain: given }), policyOf());

    expect(
      mocks.supplyChainOf.mock.calls.map((call) => (call[0] as { ports: unknown }).ports),
    ).toEqual([{ ports: "network" }, given]);
    expect(mocks.networkPorts).toHaveBeenCalledTimes(1);
    expect(mocks.networkPorts).toHaveBeenCalledWith("/p");
  });

  it("passes with the provenance it found and how many packages it covered, saying nothing of packages that verified", async () => {
    const result = verified({
      packages: {
        "@agboss/core": { status: "verified", version: "1.0.0" },
        "@agboss/cli": { status: "verified", version: "1.0.0" },
      },
    });
    mocks.supplyChainOf.mockResolvedValue(result);

    const stage = await supplyChainStage(contextOf(), policyOf());

    expect(stage).toEqual({
      report: { stage: "supply-chain", status: "passed", exitCode: 0 },
      provenance: result.provenance,
      said: "supply-chain 2 package(s)",
    });
    expect(said).toEqual([]);
  });

  it("says, for each package a signed exception let through, that it is not verified and why; a missing reason is an empty one", async () => {
    mocks.supplyChainOf.mockResolvedValue(
      verified({
        packages: {
          "@agboss/a": {
            status: "overridden",
            version: "1.2.3",
            overrideReason: "registry outage",
          },
          "@agboss/b": { status: "overridden", version: "0.0.1" },
          "@agboss/c": { status: "verified", version: "2.0.0" },
        },
      }),
    );

    await supplyChainStage(contextOf(), policyOf());

    expect(said).toEqual([
      "[supply-chain.provenance-overridden] @agboss/a@1.2.3 is not verified: registry outage",
      "[supply-chain.provenance-overridden] @agboss/b@0.0.1 is not verified: ",
    ]);
  });

  it("fails with the gate's exit at the supply-chain stage, saying each problem by its code first, and carries no provenance", async () => {
    mocks.supplyChainOf.mockResolvedValue(
      verified({
        problems: [
          { code: "supply-chain.unverified", message: "@agboss/x has no attestation" },
          { code: "supply-chain.registry", message: "registry unreachable" },
        ],
        packages: { "@agboss/y": { status: "overridden", version: "1.0.0", overrideReason: "r" } },
      }),
    );

    const stage = await supplyChainStage(contextOf(), policyOf());

    expect(said).toEqual([
      "[supply-chain.unverified] @agboss/x has no attestation",
      "[supply-chain.registry] registry unreachable",
      "[supply-chain.provenance-overridden] @agboss/y@1.0.0 is not verified: r",
    ]);
    expect(stage.report).toEqual({ stage: "supply-chain", status: "failed", exitCode: 7 });
    expect(stage.stop?.failedStage).toBe("supply-chain");
    expect([
      stage.stop?.failure.kind,
      stage.stop?.failure.code,
      stage.stop?.failure.message,
    ]).toEqual([
      "gate",
      "gate.failed",
      "2 problem(s) in the project gate (supply-chain) — see gates.yaml and agboss explain <code>",
    ]);
    expect("provenance" in stage).toBe(false);
    expect("said" in stage).toBe(false);
  });
});
