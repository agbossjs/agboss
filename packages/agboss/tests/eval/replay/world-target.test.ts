/**
 * #863 decision 145: the identity of a node suite's target — one portable digest of what the node runs: its code and
 * its bound tools, judges, guardrails and policies, its knowledge bases, the prompt and model identity of its slots,
 * the code of a transport that is a class, the application's operational configuration. No endpoint and no runtime
 * field of the machine goes in; what cannot be established leaves no digest, and says which part.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import { evalCase, EvalSuite } from "../../../src/eval/index.js";
import { checkEvalSuite } from "../../../src/eval/suite/check-suite.js";
import {
  targetIdentityOf,
  targetPartsOf,
  transportCodeParts,
} from "../../../src/eval/replay/world-target.js";
import { ModelProvider } from "../../../src/models/model-provider.decorator.js";
import { ModelCost } from "../../../src/models/cost.js";
import { seconds } from "../../../src/units/index.js";
import type { TargetWorld } from "../../../src/eval/replay/world-parts.js";
import { Agent, inline } from "../../../src/index.js";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { sha256Hex } from "../../../src/trust/canonical.js";
import type { Class } from "../../../src/components/injection.js";
import { ChatApplication, MainRouter } from "../../flow/fixtures/chat.fixture.js";
import {
  DeskAgent,
  EvalDeskApplication,
  EvalDeskModelProvider,
  EvalEmailPiiPolicy,
  GetOrderTool,
} from "../../flow/fixtures/eval-desk.fixture.js";

const digestOf = (cls: Class): string => sha256Hex(`source of ${cls.name}`);

@EvalSuite({
  name: "desk-agent-target-eval-suite",
  description: "The desk agent alone",
  target: DeskAgent,
  tenant: { tenantId: "eval-acme", plan: "pro" },
  execution: { userId: "eval-user-1" },
  cases: [evalCase({ name: "hello", input: "Hello" })],
})
class DeskAgentTargetEvalSuite {}

const meta = () => checkEvalSuite(EvalDeskApplication, DeskAgentTargetEvalSuite);

const worldOf = async (over: Partial<TargetWorld> = {}): Promise<TargetWorld> => ({
  assembled: await applicationOf(EvalDeskApplication, {}, "test"),
  sourceDigestOf: digestOf,
  closureOf: () => "complete",
  ...over,
});

const digestOfTarget = async (over: Partial<TargetWorld> = {}): Promise<string | undefined> =>
  (await targetIdentityOf(await worldOf(over), meta()))?.digest;

const none = (): RagRetrieval => ({ results: [] });

@Rag({ name: "target-plain", description: "x", scope: RagScope.Shared, topK: 1 })
class PlainRag extends RagSource {
  protected retrieve(): RagRetrieval {
    return none();
  }
}

@Rag({ name: "target-pinned", description: "x", scope: RagScope.Shared, topK: 1, version: "v1" })
class PinnedRag extends RagSource {
  protected retrieve(): RagRetrieval {
    return none();
  }
}

@Rag({ name: "target-pinned-2", description: "x", scope: RagScope.Shared, topK: 1, version: "v2" })
class PinnedTwoRag extends RagSource {
  protected retrieve(): RagRetrieval {
    return none();
  }
}

const agentWith = (rag: Class[]): Class => {
  @Agent({
    name: "ragged-agent",
    description: "Reads a knowledge base",
    prompt: inline("Answer."),
    model: "test/desk",
    input: { message: WorkflowStartTextDto },
    rag,
  })
  class RaggedAgent {}
  return RaggedAgent;
};

describe("targetIdentityOf", () => {
  it("is a digest of a pinned target, the same for the same project", async () => {
    const found = await targetIdentityOf(await worldOf(), meta());

    expect(found?.unpinned).toEqual({});
    expect(found?.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(await digestOfTarget()).toBe(found?.digest);
  });

  it("moves with the node's code and with the code of its tool", async () => {
    const base = await digestOfTarget();
    const agent = await digestOfTarget({
      sourceDigestOf: (cls) => (cls === DeskAgent ? sha256Hex("edited") : digestOf(cls)),
    });
    const tool = await digestOfTarget({
      sourceDigestOf: (cls) => (cls === GetOrderTool ? sha256Hex("edited") : digestOf(cls)),
    });

    expect(new Set([base, agent, tool]).size).toBe(3);
  });

  it("moves with the prompt and with the model its slot resolves to, and with the operational configuration", async () => {
    const world = await worldOf();
    const [workflow] = world.assembled.workflows;
    if (workflow === undefined) throw new Error("no workflow");
    const slot = Object.keys(workflow.prompts)[0];
    if (slot === undefined) throw new Error("no prompt");
    const base = (await targetIdentityOf(world, meta()))?.digest;
    const withWorkflow = async (change: object): Promise<string | undefined> =>
      (
        await targetIdentityOf(
          {
            ...world,
            assembled: {
              ...world.assembled,
              workflows: [{ ...workflow, ...change }, ...world.assembled.workflows.slice(1)],
            },
          },
          meta(),
        )
      )?.digest;

    const prompt = await withWorkflow({ prompts: { ...workflow.prompts, [slot]: "Be rude." } });
    const model = await withWorkflow({
      config: {
        ...workflow.config,
        agents: {
          ...workflow.config.agents,
          [slot]: { ...workflow.config.agents[slot], model: "test/other" },
        },
      },
    });
    const limits = await withWorkflow({
      config: {
        ...workflow.config,
        agents: {
          ...workflow.config.agents,
          [slot]: { ...workflow.config.agents[slot], maxToolCalls: 99 },
        },
      },
    });

    expect(new Set([base, prompt, model, limits]).size).toBe(4);
  });

  it("is a suite of the project and not of the machine: it names no endpoint, and the runtime's fields are not in it", async () => {
    const found = await targetIdentityOf(await worldOf(), meta());

    // the world has no environment and no lockfile, core version or `tsconfig` to read: nothing of the machine can be in it
    expect(found?.digest).toBe(await digestOfTarget());
    expect(Object.keys(await worldOf())).toEqual(["assembled", "sourceDigestOf", "closureOf"]);
  });

  it("is unpinned, with no digest, by a class the project's files do not reach or whose closure may miss code", async () => {
    const unknown = await targetIdentityOf(await worldOf({ closureOf: () => "unknown" }), meta());
    const dynamic = await targetIdentityOf(
      await worldOf({ closureOf: (cls) => (cls === GetOrderTool ? "incomplete" : "complete") }),
      meta(),
    );
    const noDigest = await targetIdentityOf(
      await worldOf({ sourceDigestOf: (cls) => (cls === DeskAgent ? undefined : digestOf(cls)) }),
      meta(),
    );

    expect(unknown?.digest).toBeUndefined();
    expect(Object.keys(unknown?.unpinned ?? {})).toContain("code:desk-agent");
    expect(dynamic?.digest).toBeUndefined();
    expect(dynamic?.unpinned["tool:get-order-tool"]).toMatch(/dynamic import/u);
    expect(noDigest?.digest).toBeUndefined();
    expect(noDigest?.unpinned["code:desk-agent"]).toMatch(/no source digest/u);
  });

  it("a knowledge base with a version is pinned by it, and another version is another digest", async () => {
    const identity = async (rag: Class) =>
      targetIdentityOf(await worldOf(), { ...meta(), target: agentWith([rag]) });

    const one = await identity(PinnedRag);
    const two = await identity(PinnedTwoRag);

    expect(one?.unpinned).toEqual({});
    expect(one?.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(one?.digest).not.toBe(two?.digest);
  });

  it("a knowledge base with neither a version nor a fingerprint leaves no digest: the suite is never skipped on a guess", async () => {
    const found = await targetIdentityOf(await worldOf(), {
      ...meta(),
      target: agentWith([PlainRag]),
    });

    expect(found?.digest).toBeUndefined();
    expect(found?.unpinned).toEqual({
      "rag:target-plain": "PlainRag has neither @Rag({ version }) nor fingerprint()",
    });
  });

  it("a provider of the slot that the application does not list leaves no digest, never a guess", async () => {
    const world = await worldOf();
    const base = await targetIdentityOf(world, meta());

    expect(base?.digest).toBeDefined();
    const broken = await targetIdentityOf(
      {
        ...world,
        assembled: {
          ...world.assembled,
          providers: [],
          workflows: world.assembled.workflows.map((workflow) => ({
            ...workflow,
            modelProviders: [],
          })),
        },
      },
      meta(),
    );
    expect(broken?.digest).toBeUndefined();
    expect(Object.keys(broken?.unpinned ?? {})).toEqual([
      "transport:eval-desk-workflow/agent:desk-agent:0",
    ]);
  });

  it("a suite with no node, or a target that is not an agent or a router, has no identity", async () => {
    expect(
      await targetIdentityOf(await worldOf(), { ...meta(), target: undefined }),
    ).toBeUndefined();
    expect(
      await targetIdentityOf(await worldOf(), { ...meta(), target: GetOrderTool }),
    ).toBeUndefined();
  });
});

describe("targetPartsOf: what the digest is made of", () => {
  it("names the node's code, its bound classes, the operational configuration, and the prompt and model of its slot — and nothing of the machine", async () => {
    const found = await targetPartsOf(await worldOf(), meta());

    expect(Object.keys(found?.parts ?? {}).sort()).toEqual([
      "code:desk-agent",
      "model:eval-desk-workflow/agent:desk-agent",
      "policy:eval-email-pii-policy",
      "prompt:eval-desk-workflow/agent:desk-agent",
      "runtime:config",
      "tool:delete-order-tool",
      "tool:get-order-tool",
      "tool:refund-tool",
    ]);
    expect(found?.unpinned).toEqual({});
    expect(found?.parts["code:desk-agent"]).toBe(digestOf(DeskAgent));
    expect(found?.parts["policy:eval-email-pii-policy"]).toBe(digestOf(EvalEmailPiiPolicy));
    expect(found?.parts["runtime:config"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(found?.parts["model:eval-desk-workflow/agent:desk-agent"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(found?.parts["prompt:eval-desk-workflow/agent:desk-agent"]).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("names a model router's slots by the router's suffix, and no slot of an agent beside it", async () => {
    const world: TargetWorld = {
      ...(await worldOf()),
      assembled: await applicationOf(ChatApplication, {}, "test"),
    };

    const found = await targetPartsOf(world, { ...meta(), target: MainRouter });

    expect(
      Object.keys(found?.parts ?? {}).filter((name) => /^(model|prompt):/u.test(name)),
    ).toEqual([
      "model:chat-workflow/router:main-router",
      "prompt:chat-workflow/router:main-router",
    ]);
    expect(found?.parts["code:main-router"]).toBe(digestOf(MainRouter));
  });

  it("has no model or prompt part for a target the slots do not name", async () => {
    const found = await targetPartsOf(await worldOf(), { ...meta(), target: agentWith([]) });

    expect(
      Object.keys(found?.parts ?? {}).filter((name) => /^(model|prompt):/u.test(name)),
    ).toEqual([]);
  });
});

describe("transportCodeParts", () => {
  const options = { description: "x", timeout: seconds(5), maxStreamDuration: seconds(5) } as const;

  @ModelProvider({ ...options, name: "target-fallback-provider", cost: ModelCost.fromResponse() })
  class FallbackProvider {
    complete(): never {
      throw new Error("not called");
    }
  }

  @ModelProvider({
    ...options,
    name: "target-transport-provider",
    cost: ModelCost.fromResponse(),
    fallback: FallbackProvider,
  })
  class TransportProvider {
    complete(): never {
      throw new Error("not called");
    }
  }

  const world = (providers: Class[], over: Partial<TargetWorld> = {}): TargetWorld => ({
    assembled: asFixture<TargetWorld["assembled"]>({ providers, workflows: [] }),
    sourceDigestOf: digestOf,
    closureOf: () => "complete",
    ...over,
  });
  const run = (at: TargetWorld, name: string) => {
    const parts: Record<string, string> = {};
    const unpinned: Record<string, string> = {};
    transportCodeParts(at, "slot", name, parts, unpinned);
    return { parts, unpinned };
  };

  it("is the code of a provider that is a class and of each class it falls back to, by the hop", () => {
    expect(run(world([TransportProvider, FallbackProvider]), "target-transport-provider")).toEqual({
      parts: {
        "transport:slot:0": digestOf(TransportProvider),
        "transport:slot:1": digestOf(FallbackProvider),
      },
      unpinned: {},
    });
  });

  it("is no part for a provider that has a driver: its settings are in the operational configuration", () => {
    expect(run(world([EvalDeskModelProvider]), "eval-desk-model-provider")).toEqual({
      parts: {},
      unpinned: {},
    });
  });

  it("is unpinned, in words, for a provider the application does not list, and for a class whose code cannot be vouched for", () => {
    expect(run(world([]), "target-transport-provider")).toEqual({
      parts: {},
      unpinned: {
        "transport:slot:0": "target-transport-provider is not a @ModelProvider of the application",
      },
    });
    const dynamic = world([TransportProvider], {
      closureOf: (cls) => (cls === TransportProvider ? "incomplete" : "complete"),
    });
    expect(Object.keys(run(dynamic, "target-transport-provider").unpinned)).toEqual([
      "transport:slot:0",
    ]);
  });

  it("stops at a provider it has seen: a fallback that names the one before it is not followed forever", () => {
    // a decorator cannot name a class declared after it: the fallback reads it when asked
    const later: { provider?: Class } = {};
    @ModelProvider({
      ...options,
      name: "target-first-provider",
      cost: ModelCost.fromResponse(),
      fallback: asFixture<{ provider: Class }>({
        get provider() {
          return later.provider;
        },
      }),
    })
    class First {
      complete(): never {
        throw new Error("not called");
      }
    }
    @ModelProvider({
      ...options,
      name: "target-second-provider",
      cost: ModelCost.fromResponse(),
      fallback: First,
    })
    class Second {
      complete(): never {
        throw new Error("not called");
      }
    }
    later.provider = Second;

    expect(Object.keys(run(world([First, Second]), "target-first-provider").parts)).toEqual([
      "transport:slot:0",
      "transport:slot:1",
    ]);
  });
});
