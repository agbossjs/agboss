/**
 * #1461 AC8, decisions 63 and 67: a provider that serves another model snapshot than the attested manifest
 * sealed gets its reply discarded before a tool or an effect sees it, the spend counted, and the execution
 * held by the framework (`model-snapshot-mismatch`, `heldByBuildId` the manifest hash). A reply from the
 * sealed snapshot, a provider that reports none, and a build that is not attested pass.
 */
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { type ChatResult, AIMessageChunk } from "../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { ExecutionLeaseRepository } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { BuildStatus, type StartedBuild } from "../../src/manifest/build-status.js";
import { SnapshotKind } from "../../src/manifest/manifest-types.js";
import { servedModelOf, snapshotGuardOf } from "../../src/run/snapshot-guard.js";
import { fakeGateway } from "../helpers.js";
import { execute } from "../helpers/flow.js";
import { HelpApplication } from "./fixture.js";
import { HelpStart } from "./fixture.js";

const SLOT = "help-workflow/agent:support-agent";

const attested = (snapshot: string | undefined): StartedBuild => ({
  status: BuildStatus.Attested,
  buildId: "build-hash-1",
  models: {
    [SLOT]: {
      provider: "default",
      model: "test/support-2025-01-31",
      ...(snapshot === undefined ? {} : { modelSnapshot: snapshot }),
      snapshotKind: SnapshotKind.Pinned,
      generationParameters: {},
      fallbackChain: [],
      modelIdentityDigest: "x",
    },
  },
});

/** A chat model whose provider says which model served each reply. */
class ServedChatModel extends FakeListChatModel {
  constructor(private readonly served: string | undefined) {
    super({ responses: ["Hello."] });
  }
  override async _generate(
    ...args: Parameters<FakeListChatModel["_generate"]>
  ): Promise<ChatResult> {
    const result = await super._generate(...args);
    for (const generation of result.generations)
      generation.message.response_metadata = {
        usage: { cost: 0.01 },
        ...(this.served === undefined ? {} : { model_name: this.served }),
      };
    return result;
  }
}

const run = async (served: string | undefined, build: StartedBuild) => {
  const built = await builtApplicationOf(
    HelpApplication,
    { handleSignals: false, gateway: fakeGateway(() => new ServedChatModel(served)) },
    { registersBuild: true, build },
  );
  try {
    const result = await execute(built.app, HelpStart, { text: "hi" });
    const hold = await built.app
      .resolve(ExecutionLeaseRepository)
      .listFrameworkHolds({ limit: 10 });
    return { result, hold: hold.items };
  } finally {
    await built.app.close();
  }
};

describe("the model snapshot on the wire", () => {
  it("reads the served model from the answer's metadata, never from a request", () => {
    expect(servedModelOf({ model_name: "a" })).toBe("a");
    expect(servedModelOf({ modelVersion: "b" })).toBe("b");
    expect(servedModelOf({ usage: {} })).toBeUndefined();
    expect(servedModelOf(undefined)).toBeUndefined();
  });

  it("holds nothing for a build that is not attested, or a slot that sealed no snapshot", () => {
    expect(snapshotGuardOf(undefined, SLOT)).toBeUndefined();
    expect(snapshotGuardOf({ status: BuildStatus.Overridden, reason: "x" }, SLOT)).toBeUndefined();
    expect(snapshotGuardOf(attested(undefined), SLOT)).toBeUndefined();
  });

  it("a reply from the sealed snapshot, or from a provider that says nothing, passes", async () => {
    expect((await run("snap-A", attested("snap-A"))).result.status).toBe(ExecutionStatus.Finished);
    expect((await run(undefined, attested("snap-A"))).result.status).toBe(ExecutionStatus.Finished);
  });

  it("AC8: a reply from another snapshot is discarded and the execution is held", async () => {
    const { result, hold } = await run("snap-B", attested("snap-A"));
    expect(result).toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.ModelSnapshotMismatch,
    });
    expect(hold).toHaveLength(1);
    expect(hold[0]?.hold).toMatchObject({
      reason: HoldReason.ModelSnapshotMismatch,
      heldByBuildId: "build-hash-1",
    });
  });

  it("the guard's error names the slot and both snapshots, nothing else", () => {
    const guard = snapshotGuardOf(attested("snap-A"), SLOT);
    const error = guard?.(
      new AIMessageChunk({ content: "secret reply", response_metadata: { model_name: "snap-B" } }),
    );
    expect(error?.message).toContain("[model.snapshot-mismatch]");
    expect(error?.message).toContain("snap-B");
    expect(error?.message).not.toContain("secret reply");
  });
});
