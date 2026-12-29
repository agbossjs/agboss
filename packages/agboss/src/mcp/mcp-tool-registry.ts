import { ComponentKind } from "../flow/runtime/records.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AnyTenantApp, ExecutionOptions, ExecutionOutput } from "../app/types.js";
import type { ToolHandler } from "../components/decorators.js";
import type { Class } from "../components/injection.js";
import { componentOf, type ToolMeta } from "../components/metadata.js";
import { adapt } from "../components/runtime.js";
import { inMcpCallFrame } from "./mcp-call-frame.js";
import { executeWithoutInputCheck } from "../app/execute-without-input-check.js";
import { withInboundMesh } from "../mesh/inbound-mesh.js";
import { changedNothing, startRefused } from "../core/made-change.js";
import { isMeshLimitError } from "../mesh/mesh-errors.js";
import { runReportMetaOf } from "./mcp-run-report.js";
import { ExecutionStatus } from "../app/types.js";
import { declarationOf, type WorkflowStartDeclaration } from "../flow/decorators/declaration.js";
import { renderToolResult, type ToolInvocationContext, type ToolOutput } from "../tools/index.js";
import {
  RESUME_TOOL,
  failureResult,
  guarded,
  isRecord,
  objectSchema,
  parseDecision,
  type McpCall,
  type ToolRegistry,
} from "./mcp-service-helpers.js";

export type { McpSessionOptions } from "./mcp-service-helpers.js";

/**
 * What an `@McpEndpoint` endpoints: its `@Tool` exports (run through the same adapter as
 * agent tool calls — DTO validation of input and output, timeout, `callId`), its workflow starts
 * (`app.execute`), and `resume_workflow` (`app.resume`) when there is a start.
 */
export function collectTools(app: AnyTenantApp, exports: readonly Class[]): ToolRegistry {
  const registry: ToolRegistry = { tools: [], handlers: new Map() };
  let hasWorkflows = false;
  for (const exp of exports) {
    const meta = toolMetaOf(exp);
    if (meta) {
      addTool(registry, { app, exp, meta });
    } else if (isStart(exp)) {
      hasWorkflows = true;
      addWorkflowStart(registry, app, exp);
    }
  }
  if (hasWorkflows) addResumeTool(registry, app);
  return registry;
}

function toolMetaOf(exp: Class): ToolMeta | undefined {
  const component = componentOf(exp);
  return component?.kind === "tool" ? component.meta : undefined;
}

const isToolHandler = (value: unknown): value is ToolHandler<unknown, unknown> =>
  isRecord(value) && typeof value.execute === "function";

interface ExportedTool {
  readonly app: AnyTenantApp;
  readonly exp: Class;
  readonly meta: ToolMeta;
}

function addTool(registry: ToolRegistry, exported: ExportedTool): void {
  const { app, exp, meta } = exported;
  const instance: unknown = app.hasTool(meta.name) ? app.resolve(exp) : undefined;
  if (!isToolHandler(instance)) {
    throw new Error(
      `@McpEndpoint exports ${exp.name}, which is not a tool of application "${app.name}"`,
    );
  }
  const tool = adapt(instance, meta);
  registry.tools.push({
    name: meta.name,
    description: meta.description,
    inputSchema: objectSchema(meta.input),
    outputSchema: objectSchema(meta.output),
  });
  registry.handlers.set(meta.name, async (call) =>
    toolResult(
      await inMcpCallFrame({ app, type: exp, name: meta.name }, call, () =>
        tool.invoke(call.args, toolCallOf(call)),
      ),
    ),
  );
}

/** A call over MCP: its signal; nothing records a cost (there is no execution to bill). */
const toolCallOf = (call: McpCall): ToolInvocationContext => ({
  signal: call.signal,
  reportCost: () => undefined,
});

const toolResult = (output: ToolOutput<unknown>): CallToolResult =>
  // a mesh limit the tool met (#398) goes back with its facts: the caller's step fails with it
  output.kind === "error" && isMeshLimitError(output.cause)
    ? failureResult(output.cause)
    : output.kind === "ok" && isRecord(output.value)
      ? {
          content: [{ type: "text", text: renderToolResult(output) }],
          // the wire takes plain JSON: a validated output is a DTO class instance, which the SDK's record check refuses
          structuredContent: JSON.parse(JSON.stringify(output.value)) as Record<string, unknown>,
        }
      : {
          content: [{ type: "text", text: renderToolResult(output) }],
          isError: output.kind === "error",
        };

/** An exported `@WorkflowStart` class: its declaration. */
const startOf = (exp: Class): WorkflowStartDeclaration | undefined => {
  const declaration = declarationOf(exp);
  return declaration?.kind === ComponentKind.WorkflowStart ? declaration : undefined;
};

const isStart = (exp: Class): boolean => startOf(exp) !== undefined;

/** The JSON schema of a start's input: its DTO's (a list or a map of fields takes any object). */
function startInputSchema(declaration: WorkflowStartDeclaration): ReturnType<typeof objectSchema> {
  const { input } = declaration.options;
  return typeof input === "function" ? objectSchema(input) : { type: "object" as const };
}

function addWorkflowStart(registry: ToolRegistry, app: AnyTenantApp, exp: Class): void {
  const declaration = startOf(exp);
  if (declaration === undefined) return;
  const { name, description } = declaration.options;
  registry.tools.push({
    name,
    description: description || `Run workflow starting at ${name}`,
    inputSchema: startInputSchema(declaration),
  });
  registry.handlers.set(name, async (call) => {
    // the call's own caller as the execution takes it: its peer is the transport's, not an option
    const { ownerId, tenant, execution } = call.session;
    const caller = { ownerId, tenant, execution };
    let reported: Record<string, string> | undefined;
    const answered = await guarded(async () => {
      // the call chain the envelope brought (#398): the execution's own calls carry it on
      const options = withInboundMesh<ExecutionOptions>(
        { ...caller, signal: call.signal },
        call.mesh,
      );
      // the app checks the payload against the start's input
      const result = await executeWithoutInputCheck(app, exp, call.args, options);
      reported = runReportMetaOf(app, call, result); // a trusted call's signed report (#398)
      return formatWorkflowOutput(result);
    }, startRefused);
    return reported === undefined ? answered : { ...answered, _meta: reported };
  });
}

/** The answer a `resume_workflow` call gives: exactly one of a `decision` (JSON text) or a free-text `reply`. */
function resumeRequestOf(
  pauseId: string,
  input: Readonly<Record<string, unknown>>,
):
  | { readonly pauseId: string; readonly decision: unknown }
  | { readonly pauseId: string; readonly reply: string } {
  const { reply, decision } = input;
  if ((reply === undefined) === (decision === undefined))
    throw new Error("give a decision or a reply, not both and not neither");
  if (reply === undefined) return { pauseId, decision: parseDecision(decision) };
  if (typeof reply !== "string") throw new Error("reply must be a string");
  return { pauseId, reply };
}

function addResumeTool(registry: ToolRegistry, app: AnyTenantApp): void {
  registry.tools.push(RESUME_TOOL);
  registry.handlers.set(RESUME_TOOL.name, (call) =>
    guarded(async () => {
      const input = isRecord(call.args) ? call.args : {};
      if (typeof input.pauseId !== "string") throw new Error("pauseId must be a string");
      const { ownerId, tenant } = call.session;
      const options = { ownerId, tenantId: tenant?.tenantId, signal: call.signal };
      const request = resumeRequestOf(input.pauseId, input);
      const result = await app.resume(request, options);
      return formatWorkflowOutput(result);
    }, changedNothing),
  );
}

function formatWorkflowOutput(result: ExecutionOutput): unknown {
  if (result.status === ExecutionStatus.Paused) {
    return {
      status: "paused",
      threadId: result.threadId,
      message: "Workflow paused, requires resume.",
      pending: result.pending,
    };
  }
  if (result.status === ExecutionStatus.Finished) return result.output;
  // stopped or cancelled by an operator (#1341): not a result, and not an error of the call
  return {
    status: result.status,
    threadId: result.threadId,
    message: `Workflow ${result.status}.`,
  };
}
