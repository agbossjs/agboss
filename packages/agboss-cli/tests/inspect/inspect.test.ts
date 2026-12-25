/**
 * #1625 AC1 — `agboss inspect <target>`: one workflow or component as a compact slice (placements with their edges
 * and Path scope, hashes, shapes, effect, bounds, tests, evals, cassettes), by kebab-case name, class name or file;
 * an unknown name is exit 2 (`inspect.not-found`) with the closest name.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planGenerate } from "../../src/scaffold/generate.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { agboss } from "../cli/agboss.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots, writeFiles } from "../day2-project.js";

let desk: string;
beforeAll(async () => {
  desk = await makeDesk("inspect");
  await applyChanges(desk, await planGenerate("workflow", "checkout-workflow", {}, desk));
  writeFiles(desk, {
    "eval-suites/desk.eval-suite.ts": [
      'export const suite = { name: "desk-suite", cases: [{ name: "refunds-case", note: "billing-agent" }] };',
      "",
    ].join("\n"),
    "eval-suites/intent-changes/desk-workflow/refund-rule.intent.yaml":
      'id: refund-rule\nworkflow: desk-workflow\nstatement: Refunds need review\nscope:\n  cohorts: ["*"]\n  nodes:\n    - billing-agent\n',
    "tests/shared.cassette.json": `${JSON.stringify(
      {
        version: 2,
        interactions: [
          {
            key: "agent:billing-agent",
            kind: "chat",
            component: "billing-agent",
            reply: { content: "ok" },
          },
          {
            key: "agent:triage-agent",
            kind: "chat",
            component: "triage-agent",
            reply: { content: "ok" },
          },
        ],
      },
      null,
      2,
    )}\n`,
  });
}, 60_000);
afterAll(() => {
  removeRoots();
});

const inspect = async (target: string, ...more: string[]) => {
  const run = await agboss(["inspect", target, "--json", ...more], desk);
  return {
    run,
    envelope: JSON.parse(run.stdout) as { ok: boolean; result: Record<string, any>; error?: any },
  };
};

describe("AC1: agboss inspect", () => {
  it("AC1: an agent by name: its placement, flow edges, Path scope, hashes, shapes, bounds, evals, cassettes and test, in a compact slice", async () => {
    const { run, envelope } = await inspect(
      "billing-agent",
      "--workflow",
      "desk-workflow",
      "--profile",
      "test",
      "--application",
      "src/desk.application.ts",
    );

    expect(run.code, run.stderr).toBe(0);
    const slice = envelope.result;
    expect(slice).toMatchObject({
      kind: "component",
      name: "billing-agent",
      className: "BillingAgent",
      componentKind: "agent",
    });
    expect(slice.file).toMatch(/billing\.agent\.ts$/);
    expect(slice.placements).toHaveLength(1);
    expect(slice.placements[0].workflow).toBe("desk-workflow");
    expect(slice.placements[0].incomingEdges.length).toBeGreaterThan(0);
    expect(slice.placements[0].outgoingEdges.length).toBeGreaterThan(0);
    expect(slice.placements[0].incomingScope.length).toBeGreaterThan(0);
    expect(slice.placements[0].incomingScope[0]).toMatchObject({
      slot: expect.any(String),
      status: expect.stringMatching(/^(current|maybe|outdated)$/),
      producers: expect.any(Array),
      builtFrom: expect.any(Array),
    });
    expect(slice.placements[0].writesScope.length).toBeGreaterThan(0);
    expect(slice.hashes.promptHash).toMatch(/\w+/);
    // billing-agent is a text agent (no input/output DTO), so io is omitted; refund-tool asserts io below
    expect(slice.bounds).toMatchObject({
      maxModelCalls: expect.any(Number),
      maxToolCalls: expect.any(Number),
      maxTokens: expect.any(Number),
    });
    expect(slice.bounds).not.toHaveProperty("timeout");
    expect(slice.evals.suites).toEqual([
      {
        suite: "desk-suite",
        file: "eval-suites/desk.eval-suite.ts",
        cases: ["refunds-case"],
      },
    ]);
    expect(slice.evals.intents).toEqual([
      "eval-suites/intent-changes/desk-workflow/refund-rule.intent.yaml",
    ]);
    expect(slice.cassettes).toEqual([
      { file: "tests/shared.cassette.json", interactions: 1, stale: expect.any(Boolean) },
    ]);
    expect(typeof slice.tests.status).toBe("string");
    expect(Array.isArray(slice.tests.files)).toBe(true);
    expect(JSON.stringify(slice).length).toBeLessThan(12_000);
    // never the other workflow's nor the other agents' bodies
    const text = JSON.stringify(slice);
    expect(text).not.toContain('answerer-agent"');
    expect(text).not.toContain("checkout-workflow");
    expect(text).not.toContain("checkout-assistant-agent");
  }, 120_000);

  it("AC1: the class name and the source file name the same component", async () => {
    const byName = await inspect("billing-agent");
    const byClass = await inspect("BillingAgent");
    const byFile = await inspect(byName.envelope.result.file);

    expect(byClass.envelope.result).toEqual(byName.envelope.result);
    expect(byFile.envelope.result).toEqual(byName.envelope.result);
  }, 120_000);

  it("AC1: a tool: the agents that use it, its schema hash, effect and its input and output", async () => {
    const { envelope } = await inspect("refund-tool");

    expect(envelope.result).toMatchObject({
      kind: "component",
      name: "refund-tool",
      componentKind: "tool",
    });
    expect(envelope.result.placements[0].usedBy).toEqual(["billing-agent"]);
    expect(envelope.result.hashes.schemaHash).toMatch(/\w+/);
    expect(envelope.result.io).toEqual(
      expect.objectContaining({ input: expect.anything(), output: expect.anything() }),
    );
    expect(envelope.result.effect).toBeDefined();
    expect(envelope.result.tests.files.length).toBeGreaterThan(0);
  }, 120_000);

  it("AC1: a workflow: its flow, starts, finishes, nodes, limits, deduplicated cassettes and no other workflow", async () => {
    const { envelope } = await inspect("desk-workflow");
    const slice = envelope.result;

    expect(slice).toMatchObject({ kind: "workflow", name: "desk-workflow" });
    expect(slice.flow.length).toBeGreaterThan(0);
    expect(slice.starts.length).toBeGreaterThan(0);
    expect(slice.finishes.length).toBeGreaterThan(0);
    expect(slice.limits).toBeDefined();
    expect(slice.nodes.map((node: { name: string }) => node.name)).toEqual(
      expect.arrayContaining(["billing-agent", "triage-agent", "answerer-agent"]),
    );
    expect(slice.nodes.some((node: { input?: unknown }) => node.input !== undefined)).toBe(true);
    expect(slice.nodes.some((node: { output?: unknown }) => node.output !== undefined)).toBe(true);
    expect(slice.cassettes).toEqual([
      { file: "tests/shared.cassette.json", interactions: 2, stale: expect.any(Boolean) },
    ]);
    const text = JSON.stringify(slice);
    expect(text).not.toContain("jsonSchema");
    expect(text).not.toContain("checkout-workflow");
    expect(text).not.toContain("checkout-assistant-agent");
  }, 120_000);

  it("AC1: an unknown name or wrong --workflow is exit 2, inspect.not-found, naming the closest", async () => {
    const { run, envelope } = await inspect("refnd-tool");
    const wrongWf = await inspect("billing-agent", "--workflow", "checkout-workflow");

    expect(run.code).toBe(2);
    expect(envelope).toMatchObject({
      ok: false,
      error: {
        code: "inspect.not-found",
        exitCode: 2,
        hint: 'Did you mean "refund-tool"?',
        details: { closest: "refund-tool" },
      },
    });
    expect(wrongWf.run.code).toBe(2);
    expect(wrongWf.envelope.error.code).toBe("inspect.not-found");
  }, 120_000);
});
