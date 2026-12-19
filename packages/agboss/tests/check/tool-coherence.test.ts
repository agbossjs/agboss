/**
 * #1527 AC2 — a tool's model-facing links: `parameterPrompts` lay the tool's own words over its
 * shared input DTO's parameter descriptions (the DTO untouched) and `preferInstead` names sibling
 * tools after its description; a sibling its agent does not bind fails the assembly — and so
 * `agboss check` — with `[tool.missing-preferred-tool]`, a key no input field has with
 * `[tool.unknown-parameter-prompt]`, both explained by the catalog and stated `since 0.1.3`; editing
 * either changes `configHash` and the manifest's `<workflow>/tool:<name>` prompt slot, and a workflow
 * that declares neither keeps its hash.
 */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import {
  Agent,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import {
  Text,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
  jsonSchemaOf,
} from "../../src/dto/index.js";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { ruleExplanationOf } from "../../src/core/diagnostics/rule-catalog.js";
import { ruleStatementOf } from "../../src/core/diagnostics/rule-statements.js";
import { promptSlotsOf } from "../../src/manifest/manifest-profile.js";
import { configSnapshot } from "../../src/run/versions.js";
import { versionOf } from "../../src/turns/index.js";
import { toolDefinitionOf } from "../../src/tools/index.js";
import type { Class } from "../../src/components/injection.js";
import { resolveTools, type AssembledWorkflow } from "../../src/workflow.js";
import type { AgentToolClass } from "../../src/components/decorators.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { describeServices, describeWorkflow } from "../../src/describe/describe-workflow.js";
import { workflowDataOf } from "../../src/describe/describe-data.js";
import { days } from "../../src/units/index.js";

/** One input DTO shared by two tools: neither may change the other's words. */
class PathDto {
  @Text({ prompt: "a path in the workspace" })
  path!: string;
}

class TextDto {
  @Text({ prompt: "the text" })
  text!: string;
}

const untypedTool = Tool as (options: object) => (cls: Class) => AgentToolClass;

const readFileTool = (): AgentToolClass =>
  untypedTool({
    name: "read-file-tool",
    description: "Reads one file",
    effect: "read-only",
    input: PathDto,
    output: TextDto,
  })(
    class ReadFileTool {
      execute(): TextDto {
        return { text: "" };
      }
    },
  );

const shellTool = (options: object): AgentToolClass =>
  untypedTool({
    name: "shell-tool",
    description: "Runs a command on a path",
    effect: "read-only",
    input: PathDto,
    output: TextDto,
    ...options,
  })(
    class ShellTool {
      execute(): TextDto {
        return { text: "" };
      }
    },
  );

@WorkflowStart({ name: "files-workflow-start", description: "A task", input: WorkflowStartTextDto })
class FilesStart {}

@WorkflowFinish({
  name: "files-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class FilesAnswer {}

/** An application whose one agent binds `tools`. */
function applicationWith(tools: readonly AgentToolClass[]): object {
  @Agent({
    name: "files-agent",
    description: "Works with files",
    prompt: inline("Work with the files."),
    model: "test/files",
    tools,
  })
  class FilesAgent {}

  @Workflow({
    name: "files-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(FilesStart).toAgent(FilesAgent).toFinish(FilesAnswer)],
    defaults: { models: { maxTokens: 100 } },
  })
  class FilesWorkflow {}

  @Application({
    name: "files-application",
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [FilesWorkflow],
    budgets: TEST_BUDGETS,
  })
  class FilesApplication {}
  return FilesApplication;
}

async function violationsOf(
  application: object,
): Promise<readonly { code: string; message: string }[]> {
  const error: unknown = await applicationOf(application as never).catch(
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ConfigError.GraphRules))
    throw new Error("expected ConfigError.GraphRules");
  return error.violations.map(({ code, message }) => ({ code, message }));
}

async function workflowOf(application: object): Promise<AssembledWorkflow> {
  const [workflow] = (await applicationOf(application as never)).workflows;
  if (workflow === undefined) throw new Error("one workflow");
  return workflow;
}

const configHashOf = (workflow: AssembledWorkflow): string => versionOf(configSnapshot(workflow));

/** The tool as the agent's model sees it, built as a run builds it. */
function definitionOf(workflow: AssembledWorkflow, name: string) {
  const tool = resolveTools(workflow, describeServices).find((one) => one.name === name);
  if (tool === undefined) throw new Error(`no ${name}`);
  return toolDefinitionOf(tool).function;
}

describe("#1527 AC2: checks preferInstead & parameterPrompts on @Tool", () => {
  it("[tool.missing-preferred-tool]: a sibling the agent does not bind fails the assembly, naming both and the agent", async () => {
    const read = readFileTool();
    const shell = shellTool({ preferInstead: [{ tool: read, when: "reading a file" }] });

    expect(await violationsOf(applicationWith([shell]))).toEqual([
      {
        code: "tool.missing-preferred-tool",
        message:
          "files-agent: ShellTool (shell-tool) preferInstead[0] prefers ReadFileTool (read-file-tool), which is not in the tools of files-agent — add it to the agent's tools or remove the link",
      },
    ]);
  });

  it("[tool.missing-preferred-tool]: a link with no `when`, or to a class that is no tool", async () => {
    const read = readFileTool();
    class NotATool {
      readonly kind = "none";
    }
    const shell = shellTool({
      preferInstead: [
        { tool: read, when: " " },
        { tool: NotATool, when: "never" },
      ],
    });

    const found = await violationsOf(applicationWith([shell, read]));

    expect(found.map((one) => one.code)).toEqual([
      "tool.missing-preferred-tool",
      "tool.missing-preferred-tool",
    ]);
    expect(found[0]?.message).toContain('has no "when"');
    expect(found[1]?.message).toContain("names NotATool, which is not a @Tool or an @ExternalTask");
  });

  it("[tool.unknown-parameter-prompt]: a key no field of the input has, or an empty prompt", async () => {
    const shell = shellTool({ parameterPrompts: { pth: "a path", path: "" } });

    expect(await violationsOf(applicationWith([shell]))).toEqual([
      {
        code: "tool.unknown-parameter-prompt",
        message:
          'ShellTool (shell-tool) parameterPrompts.pth: PathDto has no field "pth" — its fields: path',
      },
      {
        code: "tool.unknown-parameter-prompt",
        message:
          "ShellTool (shell-tool) parameterPrompts.path is empty — give the words the model reads, or remove the key",
      },
    ]);
  });

  it("a bound sibling (a thunk too) passes; the model reads the links and the prompts, the shared DTO keeps its words", async () => {
    const read = readFileTool();
    const shell = shellTool({
      preferInstead: [{ tool: () => read, when: "reading a file" }],
      parameterPrompts: { path: "never a file under .git" },
    });

    const workflow = await workflowOf(applicationWith([shell, read]));

    expect(definitionOf(workflow, "shell-tool")).toMatchObject({
      description:
        "Runs a command on a path\n\nPrefer the tool read-file-tool instead when reading a file",
      parameters: {
        properties: { path: { description: "a path in the workspace\nnever a file under .git" } },
      },
    });
    expect(definitionOf(workflow, "read-file-tool")).toMatchObject({
      description: "Reads one file",
      parameters: { properties: { path: { description: "a path in the workspace" } } },
    });
    expect(jsonSchemaOf(PathDto)).toMatchObject({
      properties: { path: { description: "a path in the workspace" } },
    });
  });

  it("agboss explain documents both codes, stated as shape rules since 0.1.3", () => {
    for (const code of ["tool.missing-preferred-tool", "tool.unknown-parameter-prompt"]) {
      expect(ruleExplanationOf(code)?.means).toMatch(/\S/u);
      expect(ruleStatementOf(code)).toEqual({ serves: "shape", severity: "error", since: "0.1.3" });
    }
  });
});

describe("#1527 AC2: the links and prompts in configHash and the manifest", () => {
  const slotsOf = (workflow: AssembledWorkflow): Record<string, unknown> =>
    Object.fromEntries(promptSlotsOf(workflow).filter(([key]) => key.includes("/tool:")));

  it("editing parameterPrompts or preferInstead changes configHash and the tool's prompt slot", async () => {
    const read = readFileTool();
    const base = await workflowOf(applicationWith([shellTool({}), read]));
    const prompted = await workflowOf(
      applicationWith([shellTool({ parameterPrompts: { path: "a" } }), read]),
    );
    const reworded = await workflowOf(
      applicationWith([shellTool({ parameterPrompts: { path: "b" } }), read]),
    );
    const linked = await workflowOf(
      applicationWith([
        shellTool({
          parameterPrompts: { path: "b" },
          preferInstead: [{ tool: read, when: "reading" }],
        }),
        read,
      ]),
    );

    const hashes = [base, prompted, reworded, linked].map(configHashOf);
    expect(new Set(hashes).size).toBe(4);
    expect(slotsOf(base)).toEqual({});
    const slots = [prompted, reworded, linked].map(
      (one) => slotsOf(one)["files-workflow/tool:shell-tool"],
    );
    expect(slots.every((slot) => slot !== undefined)).toBe(true);
    expect(new Set(slots.map((slot) => JSON.stringify(slot))).size).toBe(3);
  });

  it("a workflow that declares neither keeps the hash it had: no tool slot, no snapshot key", async () => {
    const workflow = await workflowOf(applicationWith([shellTool({}), readFileTool()]));

    expect(Object.keys(configSnapshot(workflow) as object)).not.toContain("toolPrompts");
    expect(slotsOf(workflow)).toEqual({});
  });
});

describe("#1527: agboss describe shows a tool's links and prompted parameters", () => {
  it("the text says which sibling it prefers and when, and which parameters carry its words; --json carries both", async () => {
    const read = readFileTool();
    const shell = shellTool({
      preferInstead: [{ tool: read, when: "reading a file" }],
      parameterPrompts: { path: "never a file under .git" },
    });
    const assembled = await applicationOf(applicationWith([shell, read]) as never);
    const [workflow] = assembled.workflows;
    if (workflow === undefined) throw new Error("one workflow");

    const lines = describeWorkflow(workflow);
    const data = workflowDataOf(workflow, "base", undefined, assembled);

    expect(lines.find((line) => line.includes("shell-tool ("))).toMatch(
      / · prefers read-file-tool when reading a file · parameter prompts: path$/u,
    );
    expect(lines.find((line) => line.includes("read-file-tool ("))).not.toContain("prefers");
    expect(data.tools.find((tool) => tool.name === "shell-tool")).toMatchObject({
      preferInstead: [{ tool: "read-file-tool", when: "reading a file" }],
      parameterPrompts: { path: "never a file under .git" },
    });
    expect(data.tools.find((tool) => tool.name === "read-file-tool")).not.toHaveProperty(
      "preferInstead",
    );
  });
});
