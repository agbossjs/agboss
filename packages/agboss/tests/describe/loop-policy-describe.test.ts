/**
 * #1525 — a declared `loopPolicy` where the build shows it: the agent's config (ignored tools by name,
 * a workflow's default under the agent's own), `agboss describe`'s `loopPolicy:` line and its
 * `--json` node, `configHash`, and `[limits.loop-policy-invalid]` refusing a policy at assembly.
 */
import { describe, expect, it } from "vitest";
import { Agent, Ttl, Workflow, inline } from "../../src/index.js";
import { describeWorkflow } from "../../src/describe/describe-workflow.js";
import { nodesOf } from "../../src/describe/snapshot-nodes.js";
import { configSnapshot } from "../../src/run/versions.js";
import { versionOf } from "../../src/turns/index.js";
import { workflowOf } from "../../src/testing/workflow-of.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { onStart } from "../helpers/flow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import {
  DefaultedWorkflow,
  LenientWorkflow,
  PlainWorkflow,
  SearchTool,
  SpinAnswer,
  SpinStart,
  SpinWorkflow,
} from "../graph/agent-loop/fixtures/loop-policy.fixture.js";
import { days } from "../../src/units/index.js";

const spin = await workflowOf(SpinWorkflow);
const lenient = await workflowOf(LenientWorkflow);
const defaulted = await workflowOf(DefaultedWorkflow);
const plain = await workflowOf(PlainWorkflow);

describe("#1525: the policy in the config and describe", () => {
  it("the config holds the agent's policy, ignored tools by name", () => {
    expect(lenient.config.agents["lenient-agent"]?.loopPolicy).toEqual({
      identicalCalls: { remindAt: 2, failAt: 3 },
      consecutiveErrors: { remindAt: 3, failAt: 4 },
      ignoreTools: ["search-tool"],
    });
    expect(plain.config.agents["plain-agent"]?.loopPolicy).toBeUndefined();
  });

  it("a workflow's default reaches its agents, and the config's defaults keep no tool class", () => {
    expect(defaulted.config.agents["defaulted-agent"]?.loopPolicy).toEqual({
      identicalCalls: { failAt: 2 },
    });
    expect(defaulted.config.defaults.tools).toEqual({});
  });

  it("describe prints the resolved policy; an agent with none prints no line", () => {
    expect(describeWorkflow(spin)).toContain(
      "    loopPolicy: identicalCalls remind 2, fail 3 · consecutiveErrors remind 3, fail 4 · window 20",
    );
    expect(describeWorkflow(lenient)).toContain(
      "    loopPolicy: identicalCalls remind 2, fail 3 · consecutiveErrors remind 3, fail 4 · window 20 · ignores search-tool",
    );
    expect(describeWorkflow(defaulted)).toContain(
      "    loopPolicy: identicalCalls fail 2 · window 20",
    );
    expect(describeWorkflow(plain).some((line) => line.includes("loopPolicy"))).toBe(false);
  });

  it("describe --json holds it on the agent's node", () => {
    const agent = nodesOf(lenient).find((node) => node.name === "lenient-agent")?.agent;
    expect(agent?.loopPolicy).toEqual({
      identicalCalls: { remindAt: 2, failAt: 3 },
      consecutiveErrors: { remindAt: 3, failAt: 4 },
      windowSize: 20,
      ignoreTools: ["search-tool"],
    });
    expect(nodesOf(plain).find((node) => node.name === "plain-agent")?.agent).not.toHaveProperty(
      "loopPolicy",
    );
  });

  it("configHash covers it", async () => {
    @Agent({
      name: "spin-agent",
      description: "Searches with a declared loop policy",
      prompt: inline("Search."),
      model: "test/spin",
      tools: [SearchTool],
      executionLimits: { maxToolCalls: 20, loopPolicy: { identicalCalls: { failAt: 4 } } },
    })
    class OtherSpinAgent {}

    @Workflow({
      name: "spin-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(SpinStart).toAgent(OtherSpinAgent).toFinish(SpinAnswer)],
      defaults: { models: { maxTokens: 1000 } },
      modelProvider: TestModelProvider,
    })
    class OtherSpinWorkflow {}

    const other = await workflowOf(OtherSpinWorkflow);
    expect(versionOf(configSnapshot(other))).not.toBe(versionOf(configSnapshot(spin)));
  });
});

describe("#1525: [limits.loop-policy-invalid] at assembly", () => {
  it("refuses remindAt >= failAt and failAt above maxToolCalls, naming the agent", async () => {
    @Agent({
      name: "bad-spin-agent",
      description: "A policy that can never remind",
      prompt: inline("Search."),
      model: "test/bad",
      tools: [SearchTool],
      executionLimits: {
        maxToolCalls: 4,
        loopPolicy: {
          identicalCalls: { remindAt: 3, failAt: 3 },
          consecutiveErrors: { failAt: 5 },
        },
      },
    })
    class BadSpinAgent {}

    @Workflow({
      name: "bad-spin-workflow",
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [onStart(SpinStart).toAgent(BadSpinAgent).toFinish(SpinAnswer)],
      defaults: { models: { maxTokens: 1000 } },
    })
    class BadSpinWorkflow {}

    const failure = await workflowOf(BadSpinWorkflow).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConfigError.GraphRules);
    expect((failure as ConfigError.GraphRules).violations).toEqual([
      {
        code: "limits.loop-policy-invalid",
        message:
          "bad-spin-agent: executionLimits.loopPolicy — identicalCalls.remindAt is 3, not below failAt 3: the reminder would never be read",
        nodes: ["bad-spin-agent"],
      },
      {
        code: "limits.loop-policy-invalid",
        message:
          "bad-spin-agent: executionLimits.loopPolicy — consecutiveErrors.failAt is 5, above maxToolCalls 4: the tool-call limit fails first",
        nodes: ["bad-spin-agent"],
      },
    ]);
  });
});
