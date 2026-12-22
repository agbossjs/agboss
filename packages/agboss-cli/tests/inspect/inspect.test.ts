/**
 * #1625 AC1 — `agboss inspect <target>`: one workflow or component as a compact slice (placements with their edges
 * and Path scope, hashes, shapes, effect, bounds, tests, evals, cassettes), by kebab-case name, class name or file;
 * an unknown name is exit 2 (`inspect.not-found`) with the closest name.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agboss } from "../cli/agboss.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots } from "../day2-project.js";

let desk: string;
beforeAll(async () => {
  desk = await makeDesk("inspect");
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
  it("AC1: an agent by name: its placement, flow edges, Path scope, hashes, shapes, bounds and test, in a compact slice", async () => {
    const { run, envelope } = await inspect("billing-agent");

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
    expect(Array.isArray(slice.placements[0].incomingScope)).toBe(true);
    expect(slice.hashes.promptHash).toMatch(/\w+/);
    expect(slice.bounds).toHaveProperty("maxModelCalls");
    // the generated test of an agent is a draft of todos: the gate says so, and so does the slice
    expect(typeof slice.tests.status).toBe("string");
    expect(Array.isArray(slice.tests.files)).toBe(true);
    expect(JSON.stringify(slice).length).toBeLessThan(12_000);
    // never the other workflows' nor the other agents' bodies
    expect(JSON.stringify(slice)).not.toContain('answerer-agent"');
  }, 120_000);

  it("AC1: the class name and the source file name the same component", async () => {
    const byName = await inspect("billing-agent");
    const byClass = await inspect("BillingAgent");
    const byFile = await inspect(byName.envelope.result.file);

    expect(byClass.envelope.result).toEqual(byName.envelope.result);
    expect(byFile.envelope.result).toEqual(byName.envelope.result);
  }, 120_000);

  it("AC1: a tool: the agents that use it, its schema hash and its input and output", async () => {
    const { envelope } = await inspect("refund-tool");

    expect(envelope.result).toMatchObject({
      kind: "component",
      name: "refund-tool",
      componentKind: "tool",
    });
    expect(envelope.result.placements[0].usedBy).toEqual(["billing-agent"]);
    expect(envelope.result.hashes.schemaHash).toMatch(/\w+/);
    expect(envelope.result.io).toHaveProperty("input");
    expect(envelope.result.tests.files.length).toBeGreaterThan(0);
  }, 120_000);

  it("AC1: a workflow: its flow, starts, finishes and nodes, without prompt bodies or JSON Schemas", async () => {
    const { envelope } = await inspect("desk-workflow");

    expect(envelope.result).toMatchObject({ kind: "workflow", name: "desk-workflow" });
    expect(envelope.result.flow.length).toBeGreaterThan(0);
    expect(envelope.result.nodes.map((node: { name: string }) => node.name)).toEqual(
      expect.arrayContaining(["billing-agent", "triage-agent", "answerer-agent"]),
    );
    expect(JSON.stringify(envelope.result)).not.toContain("jsonSchema");
  }, 120_000);

  it("AC1: an unknown name is exit 2, inspect.not-found, naming the closest", async () => {
    const { run, envelope } = await inspect("refnd-tool");

    expect(run.code).toBe(2);
    expect(envelope).toMatchObject({
      ok: false,
      error: { code: "inspect.not-found", exitCode: 2, details: { closest: "refund-tool" } },
    });
  }, 120_000);
});
