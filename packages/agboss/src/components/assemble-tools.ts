import { ConfigError } from "../core/error-families/config-errors.js";
import { mcpServer, type McpFacade } from "../tools/index.js";
import { z } from "zod";
import { objectSchemaOf } from "../dto/schema.js";
import { checkToolData } from "./runtime.js";
import type { McpServerClient, ServerTools } from "./mcp-client.js";
import type { ComponentOptions } from "./component-options.js";
import { createdClassesOf, type Class, type Token } from "./injection.js";
import { rememberPeerDtos, type PeerContract } from "../pii/record-dtos.js";
import { componentOf, requireComponent } from "./metadata.js";
import { depsOf } from "./container/container.js";
import type { ProviderModule } from "./container/registrations.js";
import type { AgentMeta, WorkflowMeta } from "./meta-types.js";
import type { ToolClasses } from "./assemble-checks.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { McpServerConfig } from "../config/mcp-server-config.js";
import type { McpServerHandle } from "../tools/index.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { pauseTargetOf } from "../channels/pause-targets.js";
import { externalTaskOf } from "../channels/discovery.js";

/** One `@McpServer` of the workflow: its class, name, launch config and declared tools. */
export interface McpServerPart {
  readonly cls: Class;
  readonly name: string;
  readonly config: McpServerConfig;
  readonly tools: ServerTools;
}

/** The workflow's MCP servers: handles, facades of their tools, instances (injected), names. */
export interface Mcp {
  readonly servers: readonly McpServerPart[];
  readonly handles: readonly McpServerHandle<string>[];
  readonly serverTools: readonly McpFacade[];
  readonly instances: ReadonlyMap<Token, unknown>;
}

/** A bound on tool results is a whole number of bytes from 1 (`kilobytes(64)`, #336). */
const isResultSize = (bytes: number): boolean => Number.isInteger(bytes) && bytes >= 1;

/** `[tools.max-result-size-invalid]` naming where the bound is set and what it is. */
function resultSizeViolation(owner: string, setting: string, bytes: number): RuleViolation {
  const message =
    `${owner}: ${setting} is ${String(bytes)} bytes, not a whole number of bytes from 1 — ` +
    "maxResultSize: kilobytes(64) lets a model read 64 KB of one tool result";
  return violation("tools.max-result-size-invalid", message, [owner]);
}

/**
 * The bounds on what a model reads of one tool result (#336): the workflow's
 * `defaults.tools.maxResultSize` (over its application's) and each tool's own, all at once.
 */
export function resultSizeViolations(bundle: WorkflowMeta, tools: ToolClasses): RuleViolation[] {
  const defaults = bundle.defaults.tools?.maxResultSize;
  const own = [
    ...tools.local.map((cls) => ({ cls, meta: requireComponent(cls, "tool", "workflowOf").meta })),
  ].flatMap(({ cls, meta: { maxResultSize } }) =>
    maxResultSize === undefined || isResultSize(maxResultSize)
      ? []
      : [resultSizeViolation(cls.name, "its maxResultSize", maxResultSize)],
  );
  return defaults === undefined || isResultSize(defaults)
    ? own
    : [resultSizeViolation(bundle.name, "defaults.tools.maxResultSize", defaults), ...own];
}

/** Why a class in an agent's tools is none of what `tools` takes. */
function notAToolMessage(bundle: WorkflowMeta, cls: Class): string {
  const prefix = `@Workflow "${bundle.name}": ${cls.name} in an agent's tools`;
  if (pauseTargetOf(cls)?.kind === "tool-approval")
    return `[channel.approval-role-as-tool] ${prefix} is a tool approval: it approves the tools that name it (@Tool({ approval: ${cls.name} })) — only an @ExternalTask is an agent's tool`;
  return `${prefix} is not a @Tool or an @ExternalTask`;
}

/**
 * The tool classes of the workflow's agents, checked: local `@Tool`s and the external
 * tasks they ask (#712).
 */
export function toolsOf(bundle: WorkflowMeta, agents: readonly AgentMeta[]): ToolClasses {
  const classes = [...new Set(agents.flatMap((agent) => agent.tools ?? []))];
  const asked = classes.filter((cls) => externalTaskOf(cls) !== undefined);
  for (const cls of classes) {
    if (asked.includes(cls)) continue;
    const kind = componentOf(cls)?.kind;
    if (kind !== "tool") throw new ConfigError.Component({ message: notAToolMessage(bundle, cls) });
    checkToolData(cls);
  }
  return {
    local: classes.filter((cls) => componentOf(cls)?.kind === "tool"),
    asked,
  };
}

/** `roots`, the modules' listed providers and the classes they reach through their `deps`, in the order found. */
export function reachedClassesOf(
  roots: readonly Class[],
  modules: readonly ProviderModule[],
): readonly Class[] {
  const listed = modules.flatMap((module) =>
    module.providers.flatMap((provider) => (typeof provider === "function" ? [provider] : [])),
  );
  const reached = new Set<Class>([...roots, ...listed]);
  for (const cls of reached) {
    for (const dep of depsOf(cls)) {
      if (typeof dep === "function") reached.add(dep);
    }
  }
  return [...reached];
}

/** The `@McpServer` classes among `classes`. */
export const mcpServersIn = (classes: readonly Class[]): readonly Class[] =>
  classes.filter((cls) => componentOf(cls)?.kind === "mcp-server");

/**
 * The `@McpServer` classes reachable from `roots` through their `deps` (and those of what they
 * reach), in the order found: a tool, an action or a service that lists a server in its `deps`
 * is what makes the workflow connect it.
 */
export const mcpServerClassesOf = (
  roots: readonly Class[],
  modules: readonly ProviderModule[],
): readonly Class[] => mcpServersIn(reachedClassesOf(roots, modules));

/**
 * The A2A peers (`@A2AAgent`) among `classes` and the classes they reach — those a module binds to a token too
 * (`provide(TOKEN, PeerAgent)`), and the class of a peer instance it binds (`provide(TOKEN, new PeerAgent())`) —, each
 * with its contract DTOs (review-014 B2).
 */
export function a2aContractsOf(
  classes: readonly Class[],
  modules: readonly ProviderModule[],
): readonly PeerContract[] {
  const providers = modules.flatMap((module) => module.providers);
  const instances = providers.flatMap((provider): readonly Class[] => {
    const value: unknown =
      typeof provider === "object" && "useValue" in provider ? provider.useValue : undefined;
    return typeof value === "object" && value !== null ? [value.constructor as Class] : [];
  });
  return reachedClassesOf([...classes, ...createdClassesOf(providers), ...instances], []).flatMap(
    (cls) => {
      const meta = componentOf(cls);
      if (meta?.kind !== "a2a-agent") return [];
      const { name, input, output } = meta.meta;
      return [{ agent: name, input, output }];
    },
  );
}

/**
 * The MCP servers of the classes a workflow's components reach (`mcpOf`) — and, remembered on its graph, the A2A peers
 * its kept records are masked by as its paths' DTOs are (review-014 B2).
 */
export function reachedMcpOf(
  graph: object,
  from: { readonly components: readonly Class[]; readonly modules: readonly ProviderModule[] },
  options: ComponentOptions,
): Mcp {
  const reached = reachedClassesOf(from.components, from.modules);
  rememberPeerDtos(graph, a2aContractsOf(reached, from.modules));
  return mcpOf(mcpServersIn(reached), options);
}

/** The workflow's MCP servers, their facades and instances. */
export function mcpOf(servers: readonly Class[], options: ComponentOptions): Mcp {
  const parts = servers.map((cls) => ({
    cls,
    // the declared connection and bounds, a profile's `mcpServers` shelf over them
    ...(options.mcpServerMetaOf(cls) ?? requireComponent(cls, "mcp-server", "workflowOf").meta),
  }));
  const handles = [];
  const serverTools: McpFacade[] = [];
  const instances = new Map<Token, unknown>();
  for (const server of parts) {
    const instance = new (server.cls as new () => McpServerClient<ServerTools>)();
    const handle = mcpServer(server.name, {
      headers: () => instance.headersOfRequest(),
      ...(server.config.timeout === undefined ? {} : { timeout: server.config.timeout }),
    });
    handles.push(handle);
    const facades = new Map(
      Object.entries(server.tools).map(([tool, schemas]) => [
        tool,
        handle.tool({
          tool,
          description: `${server.name}: ${tool}`,
          input: schemas.input === undefined ? z.object({}) : objectSchemaOf(schemas.input),
          output: objectSchemaOf(schemas.output),
        }),
      ]),
    );
    serverTools.push(...facades.values());
    instance.attachServerTools(facades);
    instance.attachServer({
      name: server.name,
      timeout: server.config.timeout,
      costPerCall: server.config.costPerCall,
      maxConcurrentCalls: server.config.maxConcurrentCalls,
    });
    instances.set(server.cls, instance);
  }
  return { servers: parts, handles, serverTools, instances };
}

/** The workflow's MCP servers and the server tools declared on them. */
export const mcpPartsOf = (
  mcp: Mcp,
): Pick<
  AssembledWorkflow,
  "mcpServers" | "serverTools" | "mcpServerConfigs" | "mcpServerClasses"
> => ({
  mcpServers: mcp.handles,
  serverTools: mcp.serverTools,
  mcpServerConfigs: Object.fromEntries(mcp.servers.map((s) => [s.name, s.config])),
  mcpServerClasses: new Map(mcp.servers.map((s) => [s.cls, s.name] as const)),
});
