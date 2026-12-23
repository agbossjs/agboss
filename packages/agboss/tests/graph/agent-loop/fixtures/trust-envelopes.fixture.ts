/**
 * The #1527 test application: an agent with a narrow read tool, a broad shell tool that refuses file
 * reads with a guide (returned or thrown), a lookup over an MCP server whose data and failures are
 * untrusted, a tool behind an owner approval, and a tool interceptor that guides calls and reads
 * every failure. What each hook saw goes to `trustLog`.
 */
import { McpTransport } from "../../../../src/config/mcp-server-config.js";
import {
  AfterToolError,
  Agent,
  PiiKind,
  PiiPolicy,
  BeforeTool,
  PauseRespondent,
  Tool,
  ToolApproval,
  ToolCallDecision,
  ToolInterceptor,
  ToolRefusal,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  withToolGuide,
  type ToolErrorContext,
  type ToolErrorResult,
} from "../../../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import { Application } from "../../../../src/application/application.js";
import { McpServer, McpServerClient } from "../../../../src/mcp/index.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";

/** What the hooks saw, in order. */
export const trustLog: unknown[] = [];

export class PathQuery {
  @Text({ prompt: "a path in the workspace" })
  path!: string;
}

export class FileText {
  @Text({ prompt: "the file's text" })
  text!: string;
}

export class ShellCommand {
  @Text({ prompt: "a shell command" })
  command!: string;
}

export class ShellOutput {
  @Text({ prompt: "what it printed" })
  stdout!: string;
}

/** A file's text; a log file comes with the tool's own advice to the model. */
@Tool({
  name: "read-file-tool",
  description: "Reads one file",
  effect: "read-only",
  input: PathQuery,
  output: FileText,
})
export class ReadFileTool {
  execute({ path }: PathQuery): FileText {
    const text = Object.assign(new FileText(), { text: `contents of ${path}` });
    if (path === "owner.log") return withToolGuide(text, "Ask its owner, ann@acme.io.");
    return path.endsWith(".log")
      ? withToolGuide(text, "Logs are long: read only their tail.")
      : text;
  }
}

/** A broad tool: refuses reading files (returned) and deleting them (thrown), each with a guide. */
@Tool({
  name: "shell-tool",
  description: "Runs a shell command",
  effect: "read-only",
  input: ShellCommand,
  output: ShellOutput,
  parameterPrompts: { command: "never cat or rm a file with it" },
  preferInstead: [{ tool: ReadFileTool, when: "reading a file" }],
})
export class ShellTool {
  execute({ command }: ShellCommand): ShellOutput | ToolRefusal {
    if (command.startsWith("cat "))
      return ToolRefusal.of({ reason: "file read", guide: "Use read-file-tool" });
    if (command.startsWith("rm ")) throw ToolRefusal.of({ reason: "deleting is not allowed" });
    return { stdout: `ran ${command}` };
  }
}

const boardTools = { lookup: { input: PathQuery, output: FileText } };

/** A document board over MCP (stubbed in tests: `mockMcp(BoardServer)`). */
@McpServer({
  name: "board",
  transport: McpTransport.Stdio,
  command: process.execPath,
  args: [],
  effect: "reads",
  tools: boardTools,
})
export class BoardServer extends McpServerClient<typeof boardTools> {}

@Tool({
  name: "board-tool",
  description: "A document from the board",
  effect: "read-only",
  input: PathQuery,
  output: FileText,
  deps: [BoardServer],
})
export class BoardTool {
  constructor(private readonly server: BoardServer) {}

  execute(query: PathQuery): Promise<FileText> {
    return this.server.call("lookup", query);
  }
}

@ToolApproval({
  name: "deploy-tool-approval",
  description: "A person approves each deploy",
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
export class DeployToolApproval {}

/** A tool behind an approval: its before hook's guide must survive the pause. */
@Tool({
  name: "deploy-tool",
  description: "Deploys a path",
  effect: "read-only",
  approval: DeployToolApproval,
  input: PathQuery,
  output: FileText,
})
export class DeployTool {
  execute({ path }: PathQuery): FileText {
    return Object.assign(new FileText(), { text: `deployed ${path}` });
  }
}

/** Guides the deploys, reads every failure; a remote one gets a guide of its own. */
@ToolInterceptor({ name: "trust-tool-interceptor" })
export class TrustToolInterceptor {
  @BeforeTool(DeployTool)
  guideDeploy(): ToolCallDecision {
    return ToolCallDecision.allow({ guide: "Tell the person what was deployed." });
  }

  @AfterToolError(ShellTool)
  explainShell(error: ToolErrorContext): ToolErrorResult {
    trustLog.push({ hook: "shell", kind: error.kind, message: error.message });
    return { message: error.message };
  }

  afterAnyToolError(error: ToolErrorContext): ToolErrorResult {
    trustLog.push({
      hook: "any",
      tool: error.tool.name,
      kind: error.kind,
      message: error.message,
      isRemote: error.isRemote,
    });
    return error.isRemote
      ? { message: "the board did not answer", guide: "Answer without the board." }
      : { message: error.message };
  }
}

@WorkflowStart({ name: "trust-workflow-start", description: "A task", input: WorkflowStartTextDto })
export class TrustStart {}

@WorkflowFinish({
  name: "trust-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class TrustAnswer {}

@Agent({
  name: "trust-agent",
  description: "Works with files",
  prompt: inline("Work with the files."),
  model: "test/trust",
  tools: [ReadFileTool, ShellTool, BoardTool, DeployTool],
  toolInterceptors: [TrustToolInterceptor],
})
export class TrustAgent {}

@Workflow({
  name: "trust-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(TrustStart).toAgent(TrustAgent).toFinish(TrustAnswer)],
  defaults: { models: { maxTokens: 1000 } },
})
export class TrustWorkflow {}

@Application({
  name: "trust-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TrustWorkflow],
  budgets: TEST_BUDGETS,
})
export class TrustApplication {}

@PiiPolicy({
  name: "trust-contact-pii-policy",
  description: "Hides email addresses from models",
  rules: [PiiKind.Email.tokenize()],
})
export class TrustContactPiiPolicy {}

/** The same workflow under a PII policy: a guide is masked like every text its model reads. */
@Application({
  name: "masked-trust-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TrustWorkflow],
  piiPolicies: [TrustContactPiiPolicy],
  budgets: TEST_BUDGETS,
})
export class MaskedTrustApplication {}
