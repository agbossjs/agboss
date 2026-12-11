/**
 * #998: `agboss generate test (<src-file>… | --missing)` — draft tests for the components that have
 * none, never over a file that exists; the project gate (#997) calls a draft `[test.incomplete]`.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { specFromFlags } from "../../src/scaffold/flags.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { agbossIn } from "./project-checks.js";

const tmp = new URL("../../.scaffold-tmp", import.meta.url).pathname;
const project = join(tmp, `drafts-${String(process.pid)}`);
const TOOL_TEST = "tests/tools/search-orders.tool.test.ts";
const AGENT_TEST = "tests/agents/answerer/answerer.agent.test.ts";

interface Created {
  readonly created?: readonly string[];
  readonly warnings?: readonly string[];
}
const generated = async (
  args: readonly string[],
): Promise<{ code: boolean; json: Created; out: string }> => {
  const call = await agbossIn(project, ["generate", "test", ...args, "--json"]);
  return { code: call.ok, json: JSON.parse(call.stdout) as Created, out: call.out };
};

beforeAll(async () => {
  mkdirSync(tmp, { recursive: true });
  const spec = specFromFlags("desk", {
    yes: true,
    agents: "answerer-agent:Answers questions",
    tools: "answerer-agent:search-orders-tool",
  }) as WorkflowSpec;
  await applyChanges(project, { create: planProject(spec), modify: [] });
  rmSync(join(project, TOOL_TEST));
  rmSync(join(project, AGENT_TEST));
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

describe("agboss generate test", () => {
  it("--dry-run lists the drafts and writes nothing", async () => {
    const call = await agbossIn(project, ["generate", "test", "--missing", "--dry-run"]);

    expect(call.ok, call.out).toBe(true);
    expect(call.out).toContain(TOOL_TEST);
    expect(call.out).toContain(AGENT_TEST);
    expect(existsSync(join(project, TOOL_TEST))).toBe(false);
  });

  it("--missing writes a draft of todos for each component without a test: no assertion, no tautology", async () => {
    const made = await generated(["--missing"]);

    expect(made.code, made.out).toBe(true);
    expect(made.json.created).toEqual(expect.arrayContaining([TOOL_TEST, AGENT_TEST]));
    const draft = readFileSync(join(project, TOOL_TEST), "utf8");
    expect(draft).toContain("describe(SearchOrdersTool.name");
    expect(draft).toContain('it.todo("returns its output for a valid input")');
    expect(draft).not.toMatch(/expect\(|toBe\(true\)/);
    expect(readFileSync(join(project, AGENT_TEST), "utf8")).toContain("testAgent");
  });

  it("the gate calls a draft incomplete, and a second --missing has nothing to add", async () => {
    const gate = await agbossIn(project, ["gate", "check", "pull-request"]);
    const again = await generated(["--missing"]);

    expect(gate.ok).toBe(false);
    expect(gate.out).toContain("test.incomplete SearchOrdersTool");
    // the agent is referenced by the workflow test, but an agent with tools needs one that calls testAgent
    expect(gate.out).toContain("test.agent-needs-test-agent AnswererAgent");
    expect(again.code, again.out).toBe(true);
    expect(again.json.created ?? []).toEqual([]);
  });

  it("a file the draft would overwrite is left as it is, and said", async () => {
    const named = await generated(["src/tools/search-orders.tool.ts"]);

    expect(named.code, named.out).toBe(true);
    expect(named.json.created ?? []).toEqual([]);
    expect(named.out).toContain(`left out: ${TOOL_TEST} exists`);
  });

  it("<src-file> and --missing together, a file no component is in, and neither are usage errors", async () => {
    const both = await agbossIn(project, [
      "generate",
      "test",
      "--missing",
      "src/tools/search-orders.tool.ts",
    ]);
    const none = await agbossIn(project, ["generate", "test"]);
    const unknown = await agbossIn(project, ["generate", "test", "src/nowhere.ts"]);

    expect(both.ok).toBe(false);
    expect(none.ok).toBe(false);
    expect(unknown.ok).toBe(false);
    expect(unknown.out).toContain("no component the application reaches");
  });
});
