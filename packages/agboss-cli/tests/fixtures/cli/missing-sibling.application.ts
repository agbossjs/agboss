import { Agent, Application, Tool, Ttl, Workflow, inline } from "../../../../agboss/src/index.js";
import { Text } from "../../../../agboss/src/dto/index.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { TestAnswer, TestChat } from "../../../../agboss/tests/fixtures/test-flow/test.flow.js";
import { onStart } from "../../../../agboss/tests/helpers/flow.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { days } from "@agboss/core/units";

/** `agboss check` fixture (#1527 M2): the shell tool prefers a read tool its agent does not bind. */
export class PathQuery {
  @Text({ prompt: "a path" })
  path!: string;
}

export class FileText {
  @Text({ prompt: "the text" })
  text!: string;
}

@Tool({
  name: "read-file-tool",
  description: "Reads one file",
  effect: "read-only",
  input: PathQuery,
  output: FileText,
})
export class ReadFileTool {
  execute({ path }: PathQuery): FileText {
    return { text: path };
  }
}

@Tool({
  name: "shell-tool",
  description: "Runs a command",
  effect: "read-only",
  input: PathQuery,
  output: FileText,
  preferInstead: [{ tool: ReadFileTool, when: "reading files" }],
})
export class ShellTool {
  execute({ path }: PathQuery): FileText {
    return { text: path };
  }
}

@Agent({
  name: "shell-agent",
  description: "Works in a shell",
  model: "test/shell",
  prompt: inline("Work in the shell."),
  tools: [ShellTool],
})
export class ShellAgent {}

@Workflow({
  name: "shell-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(TestChat).toAgent(ShellAgent).toFinish(TestAnswer)],
})
export class ShellWorkflow {}

@Application({
  name: "shell-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [ShellWorkflow],
  budgets: TEST_BUDGETS,
})
export class ShellApplication {}
