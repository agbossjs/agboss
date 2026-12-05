/**
 * #863 decision 145: the identity of the node a suite of one node runs, read from the application as the profile resolves it
 * (never a secret) and from the analyzer's digests; a workflow suite has none and assembles nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CliApplication } from "../../src/cli/cli-application.js";
import type { CommandContext } from "../../src/cli/context.js";
import type { SurfaceWork } from "../../src/eval/suite-surfaces-cli.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    assembleApplication: vi.fn(),
    checkEvalSuite: vi.fn(),
    targetIdentityOf: vi.fn(),
    loadEvalSuites: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/cli/cli-application.js", () => ({
  assembleApplication: lazy("assembleApplication"),
}));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  checkEvalSuite: lazy("checkEvalSuite"),
  targetIdentityOf: lazy("targetIdentityOf"),
  loadEvalSuites: lazy("loadEvalSuites"),
}));

const { targetIdentityOfFound, targetIdentityReaderOf } =
  await import("../../src/eval/target-identity.js");

class Node {
  readonly kind = "node";
}
class Suite {
  readonly kind = "suite";
}
class App {
  readonly kind = "app";
}
const loaded = asFixture<CliApplication>({ application: App });
const found = asFixture<Parameters<typeof targetIdentityOfFound>[3]>({ name: "s", suite: Suite });
const contextWith = (profile?: string) =>
  asFixture<CommandContext>({
    values: profile === undefined ? {} : { profile },
    io: { registerTypeScript: false },
  });
const how = {
  sourceDigestOf: (cls: { name: string }) => `d-${cls.name}`,
  closureOf: () => "complete" as const,
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.assembleApplication.mockResolvedValue({ assembled: true });
  mocks.checkEvalSuite.mockReturnValue({ target: Node });
  mocks.targetIdentityOf.mockResolvedValue({ digest: "t", unpinned: {} });
});

describe("targetIdentityOfFound", () => {
  it("is none for a workflow suite, and assembles nothing for it", async () => {
    mocks.checkEvalSuite.mockReturnValue({ target: undefined });
    const work: SurfaceWork = {};

    expect(await targetIdentityOfFound(contextWith(), loaded, how, found, work)).toBeUndefined();
    expect(mocks.assembleApplication).not.toHaveBeenCalled();
    expect(work).toEqual({});
  });

  it("is the core's identity of the node on the application assembled without secrets, by the profile the run names", async () => {
    const context = contextWith("staging");
    const work: SurfaceWork = {};

    const identity = await targetIdentityOfFound(context, loaded, how, found, work);

    expect(identity).toEqual({ digest: "t", unpinned: {} });
    expect(mocks.checkEvalSuite).toHaveBeenCalledWith(loaded.application, Suite);
    expect(mocks.assembleApplication).toHaveBeenCalledWith(context, loaded, "staging", {
      withoutSecrets: true,
    });
    const [world, meta] = mocks.targetIdentityOf.mock.calls[0] ?? [];
    expect(meta).toEqual({ target: Node });
    expect(world.assembled).toBe(work.assembled);
    expect(world.sourceDigestOf(Node)).toBe("d-Node");
    expect(world.closureOf).toBe(how.closureOf);
  });

  it("assembles once for the suites that share the work, and reads a digest only where the context has one", async () => {
    const work: SurfaceWork = {};

    await targetIdentityOfFound(contextWith(), loaded, how, found, work);
    await targetIdentityOfFound(contextWith(), loaded, { closureOf: how.closureOf }, found, work);

    expect(mocks.assembleApplication).toHaveBeenCalledTimes(1);
    expect(mocks.targetIdentityOf.mock.calls[1]?.[0].sourceDigestOf(Node)).toBeUndefined();
  });
});

describe("targetIdentityReaderOf", () => {
  const other = asFixture<Parameters<typeof targetIdentityOfFound>[3]>({ name: "other" });

  it("finds the suite by its name among the suites of the application, and reads its identity: loading nothing until asked", async () => {
    const context = contextWith();
    mocks.loadEvalSuites.mockResolvedValue([other, found]);
    const read = targetIdentityReaderOf(context, loaded, how);
    expect(mocks.loadEvalSuites).not.toHaveBeenCalled();

    expect(await read("s")).toEqual({ digest: "t", unpinned: {} });

    expect(mocks.loadEvalSuites).toHaveBeenCalledWith(loaded.application, { typescript: false });
    expect(mocks.checkEvalSuite).toHaveBeenCalledWith(loaded.application, Suite);
  });

  it("is none for a name no suite has, and assembles the application once for every suite it reads", async () => {
    mocks.loadEvalSuites.mockResolvedValue([other, found]);
    const read = targetIdentityReaderOf(contextWith(), loaded, how);

    expect(await read("missing")).toBeUndefined();
    expect(mocks.assembleApplication).not.toHaveBeenCalled();
    await read("s");
    await read("s");

    expect(mocks.assembleApplication).toHaveBeenCalledTimes(1);
  });
});
