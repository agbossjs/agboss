/**
 * #863 PR B: the manifest of a suite's node and of a model judge, built on the application as assembled. Each part comes
 * from the primitive that already exists (the node's source digest, the rendered prompt and model identity of its slots,
 * the judge's surface); what the runtime adds — the core, the lockfile, the compiler options and the endpoint of the
 * model and of every hop of its fallback chain — is in the manifest; whatever cannot be established is unpinned and the
 * manifest is never replayable.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import { evalCase, EvalSuite } from "../../../src/eval/index.js";
import { checkEvalSuite } from "../../../src/eval/suite/check-suite.js";
import { isReplayable, manifestDigestOf } from "../../../src/eval/replay/manifest.js";
import {
  judgeReplayManifestOf,
  nodeReplayManifestOf,
  stepNodesOf,
  stepReplayManifestOf,
  type ReplayWorld,
} from "../../../src/eval/replay/world.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { Injectable } from "../../../src/index.js";
import type { RuntimeGraph } from "../../../src/flow/runtime/graph-model.js";
import { readOnlyToolsOf } from "../../../src/eval/replay/step-tools.js";
import {
  CompanyReviewApplication,
  JobOfferWorkflowStart,
} from "../../flow/fixtures/children.fixture.js";
import { sha256Hex } from "../../../src/trust/canonical.js";
import type { Class } from "../../../src/components/injection.js";
import {
  AnswerGroundedJudge,
  DeskAgent,
  DeskWorkflowStart,
  EvalDeskApplication,
  EvalEmailPiiPolicy,
  DeleteOrderTool,
  GetOrderTool,
  RefundTool,
} from "../../flow/fixtures/eval-desk.fixture.js";

const TENANT = { tenantId: "eval-acme", plan: "pro" } as const;
const EXECUTION = { userId: "eval-user-1" } as const;

@EvalSuite({
  name: "desk-agent-manifest-eval-suite",
  description: "The desk agent alone",
  target: DeskAgent,
  tenant: TENANT,
  execution: EXECUTION,
  cases: [evalCase({ name: "hello", input: "Hello" })],
})
class DeskAgentManifestEvalSuite {}

const digestOf = (cls: Class): string => sha256Hex(`source of ${cls.name}`);

const worldOf = async (over: Partial<ReplayWorld> = {}): Promise<ReplayWorld> => ({
  assembled: await applicationOf(EvalDeskApplication, {}, "test"),
  env: {},
  sourceDigestOf: digestOf,
  closureOf: () => "complete",
  runtime: { coreVersion: "0.1.2", lockfileDigest: sha256Hex("lock"), tsconfigDigest: "ts" },
  files: {},
  judgeSurfaceOf: (name) => (name === "answer-grounded-judge" ? sha256Hex("surface") : undefined),
  ...over,
});

const meta = () => checkEvalSuite(EvalDeskApplication, DeskAgentManifestEvalSuite);

describe("nodeReplayManifestOf", () => {
  it("is pinned, with the node's code and its tools, the runtime, the slot's prompt and model and the endpoint", async () => {
    const manifest = await nodeReplayManifestOf(await worldOf(), meta());

    const names = Object.keys(manifest?.parts ?? {});

    expect(manifest && isReplayable(manifest)).toBe(true);
    expect(names).toEqual(
      expect.arrayContaining([
        "code:desk-agent",
        "tool:get-order-tool",
        "tool:refund-tool",
        "core",
        "lockfile",
        "tsconfig",
        "runtime:config",
        "mode:tool-eval",
      ]),
    );
    expect(
      ["model:", "prompt:", "endpoint:"].map((kind) => names.some((name) => name.startsWith(kind))),
    ).toEqual([true, true, true]);
    expect(manifest?.parts["policy:eval-email-pii-policy"]).toBe(digestOf(EvalEmailPiiPolicy));
  });

  it("every part's name is a forward-slash identifier: no path and no OS separator", async () => {
    const manifest = await nodeReplayManifestOf(await worldOf(), meta());

    for (const part of Object.keys(manifest?.parts ?? {})) {
      expect(part).not.toMatch(/\\/u);
      expect(part).not.toMatch(/^[A-Za-z]:|^\//u);
    }
  });

  it("is the same manifest for the same project and another one when anything it rests on changes", async () => {
    const base = await nodeReplayManifestOf(await worldOf(), meta());
    const again = await nodeReplayManifestOf(await worldOf(), meta());
    const changed = async (over: Partial<ReplayWorld>): Promise<string> => {
      const found = await nodeReplayManifestOf(await worldOf(over), meta());
      if (found === undefined) throw new Error("no manifest");
      return manifestDigestOf(found);
    };
    if (base === undefined || again === undefined) throw new Error("no manifest");

    expect(manifestDigestOf(again)).toBe(manifestDigestOf(base));
    const baseDigest = manifestDigestOf(base);
    expect(
      await changed({
        runtime: { coreVersion: "0.1.3", lockfileDigest: sha256Hex("lock"), tsconfigDigest: "ts" },
      }),
    ).not.toBe(baseDigest);
    expect(
      await changed({
        runtime: { coreVersion: "0.1.2", lockfileDigest: sha256Hex("other"), tsconfigDigest: "ts" },
      }),
    ).not.toBe(baseDigest);
    expect(
      await changed({
        runtime: { coreVersion: "0.1.2", lockfileDigest: sha256Hex("lock"), tsconfigDigest: "es" },
      }),
    ).not.toBe(baseDigest);
    expect(
      await changed({
        sourceDigestOf: (cls) => (cls === RefundTool ? sha256Hex("edited") : digestOf(cls)),
      }),
    ).not.toBe(baseDigest);
    expect(
      await changed({
        sourceDigestOf: (cls) => (cls === DeskAgent ? sha256Hex("edited") : digestOf(cls)),
      }),
    ).not.toBe(baseDigest);
  });

  it("a changed tool is named by the tool, not only by the node", async () => {
    const base = await nodeReplayManifestOf(await worldOf(), meta());
    const edited = await nodeReplayManifestOf(
      await worldOf({
        sourceDigestOf: (cls) => (cls === GetOrderTool ? sha256Hex("edited") : digestOf(cls)),
      }),
      meta(),
    );

    expect(base?.parts["tool:get-order-tool"]).not.toBe(edited?.parts["tool:get-order-tool"]);
    expect(base?.parts["tool:refund-tool"]).toBe(edited?.parts["tool:refund-tool"]);
  });

  it("the transport endpoint is read from the environment's resolution of the driver: another URL is another part", async () => {
    const world = await worldOf();
    const base = await nodeReplayManifestOf(world, meta());
    const key = Object.keys(base?.parts ?? {}).find((part) => part.startsWith("endpoint:"));

    expect(key).toBeDefined();
    expect(base?.parts[key ?? ""]).toBe(sha256Hex("http://eval-desk.test/v1"));
  });

  it("without a lockfile, a core version, or a class the project's files reach, the manifest is unpinned and says which", async () => {
    const noLock = await nodeReplayManifestOf(
      await worldOf({
        runtime: { coreVersion: "0.1.2", lockfileDigest: undefined, tsconfigDigest: "" },
      }),
      meta(),
    );
    const noCore = await nodeReplayManifestOf(
      await worldOf({
        runtime: { coreVersion: undefined, lockfileDigest: sha256Hex("l"), tsconfigDigest: "" },
      }),
      meta(),
    );
    const unreached = await nodeReplayManifestOf(
      await worldOf({ closureOf: () => "unknown" }),
      meta(),
    );
    const dynamic = await nodeReplayManifestOf(
      await worldOf({ closureOf: (cls) => (cls === DeskAgent ? "incomplete" : "complete") }),
      meta(),
    );
    const noDigest = await nodeReplayManifestOf(
      await worldOf({
        sourceDigestOf: (cls) => (cls === GetOrderTool ? undefined : digestOf(cls)),
      }),
      meta(),
    );

    expect(noLock?.unpinned.lockfile).toBe("no dependency lockfile");
    expect(noCore?.unpinned.core).toBe("the @agboss/core version is not known");
    expect(Object.keys(unreached?.unpinned ?? {})).toContain("code:desk-agent");
    expect(dynamic?.unpinned["code:desk-agent"]).toMatch(/dynamic import/u);
    expect(noDigest?.unpinned["tool:get-order-tool"]).toMatch(/no source digest/u);
    for (const manifest of [noLock, noCore, unreached, dynamic, noDigest])
      expect(manifest && isReplayable(manifest)).toBe(false);
  });

  it("an endpoint that does not resolve (a driver's base URL from a variable that is not set) is unpinned, never guessed", async () => {
    const world = await worldOf();
    // the provider of the application reads its URL as written: remove the provider's name from the application's table
    const broken: ReplayWorld = {
      ...world,
      assembled: {
        ...world.assembled,
        providers: [],
        workflows: world.assembled.workflows.map((workflow) => ({
          ...workflow,
          modelProviders: [],
        })),
      },
    };

    const manifest = await nodeReplayManifestOf(broken, meta());

    expect(
      Object.entries(manifest?.unpinned ?? {}).some(
        ([part, why]) => part.startsWith("endpoint:") && why.includes("is not a @ModelProvider"),
      ),
    ).toBe(true);
  });

  it("a suite with no node is no node manifest", async () => {
    expect(
      await nodeReplayManifestOf(await worldOf(), { ...meta(), target: undefined }),
    ).toBeUndefined();
  });
});

describe("judgeReplayManifestOf", () => {
  const judge = AnswerGroundedJudge;

  it("rests on the judge's surface, the runtime and the endpoint of its model", async () => {
    const manifest = judgeReplayManifestOf(await worldOf(), judge, meta());

    expect(manifest.parts["judge:answer-grounded-judge"]).toBe(sha256Hex("surface"));
    expect(manifest.parts.core).toBe(sha256Hex("0.1.2"));
    expect(Object.keys(manifest.parts).some((part) => part.startsWith("endpoint:"))).toBe(true);
    expect(isReplayable(manifest)).toBe(true);
  });

  it("a judge with no surface is unpinned: nothing says what it was", async () => {
    const manifest = judgeReplayManifestOf(
      await worldOf({ judgeSurfaceOf: () => undefined }),
      judge,
      meta(),
    );

    expect(manifest.unpinned["judge:answer-grounded-judge"]).toBe("the judge has no surface");
    expect(isReplayable(manifest)).toBe(false);
  });
});

@EvalSuite({
  name: "desk-workflow-manifest-eval-suite",
  description: "The desk's workflow",
  start: DeskWorkflowStart,
  cases: [
    evalCase({ name: "hello", tenant: TENANT, execution: EXECUTION, input: { text: "Hello" } }),
  ],
})
class DeskWorkflowManifestEvalSuite {}

describe("stepReplayManifestOf and stepNodesOf (decision 142)", () => {
  it("the manifest of a workflow's node is the manifest of a suite of that one node", async () => {
    const world = await worldOf();
    const [node] = stepNodesOf(
      world.assembled,
      checkEvalSuite(EvalDeskApplication, DeskWorkflowManifestEvalSuite),
    );
    if (node === undefined) throw new Error("no node");

    const step = await stepReplayManifestOf(
      world,
      checkEvalSuite(EvalDeskApplication, DeskWorkflowManifestEvalSuite),
      node,
    );
    const alone = await nodeReplayManifestOf(world, meta());

    expect(node).toEqual({ id: "desk-agent", component: DeskAgent, kind: ComponentKind.Agent });
    expect(step.parts["code:desk-agent"]).toBe(alone?.parts["code:desk-agent"]);
    expect(Object.keys(step.parts)).toEqual(
      expect.arrayContaining(["tool:get-order-tool", "core", "mode:tool-eval"]),
    );
    expect(isReplayable(step)).toBe(true);
  });

  it("a workflow suite's nodes are the agents and model routers of the workflow its start opens", async () => {
    const world = await worldOf();

    expect(
      stepNodesOf(
        world.assembled,
        checkEvalSuite(EvalDeskApplication, DeskWorkflowManifestEvalSuite),
      ).map((node) => node.id),
    ).toEqual(["desk-agent"]);
  });

  it("the agents of a child workflow it launches are its nodes too: a child's own steps replay one by one", async () => {
    const assembled = await applicationOf(CompanyReviewApplication, {}, "test");

    const ids = stepNodesOf(assembled, { start: JobOfferWorkflowStart }).map((node) => node.id);

    expect(ids).toEqual(
      expect.arrayContaining([
        "company-picker-agent",
        "job-offer-agent",
        "company-reviewer-agent",
        "grader-agent",
      ]),
    );
    // another start's workflow is not this one's
    expect(ids).not.toContain("company-finder-agent");
  });

  it("a suite of one node, and a start no workflow opens, have none", async () => {
    const world = await worldOf();

    expect(stepNodesOf(world.assembled, meta())).toEqual([]);
    expect(stepNodesOf(world.assembled, { start: AnswerGroundedJudge })).toEqual([]);
  });
});

describe("readOnlyToolsOf (decision 142)", () => {
  it("names the tools of a workflow's agents declared read-only, and none that writes", async () => {
    const assembled = await applicationOf(EvalDeskApplication, {}, "test");
    const [workflow] = assembled.workflows;
    if (workflow === undefined) throw new Error("no workflow");

    expect([...readOnlyToolsOf(workflow.graph)].sort()).toEqual([
      "delete-order-tool",
      "get-order-tool",
    ]);
  });

  it("reads agents only, an agent with no tools, and a tool entry only when it is a tool", () => {
    @Injectable({ effect: "read-only", reason: "a service that only reads" })
    class Reader {
      readonly reads = true;
    }
    class Undeclared {
      readonly declared = false;
    }
    const node = (kind: ComponentKind, tools?: Class[]) => ({
      declaration: { kind, options: tools === undefined ? {} : { tools } },
    });
    const graph = asFixture<RuntimeGraph>({
      nodes: new Map([
        ["a", node(ComponentKind.Agent, [GetOrderTool, RefundTool, Reader, Undeclared])],
        ["b", node(ComponentKind.Agent)],
        ["r", node(ComponentKind.Router, [DeleteOrderTool])],
      ]),
    });

    expect([...readOnlyToolsOf(graph)]).toEqual(["get-order-tool"]);
  });
});
