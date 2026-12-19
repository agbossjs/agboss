import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AuthModel } from "./openapi-auth.js";
import { dtoClassSource, dtoFileStem } from "./openapi-dto.js";
import type { ApiNames, OperationEffect } from "./openapi-effect.js";
import { modelOf, type OpenApiOptions } from "./openapi-model.js";
import { projectChanges } from "./openapi-project.js";
import { serviceSource, type ApiSettings } from "./openapi-service.js";
import type { OperationModel } from "./openapi-spec.js";
import { serviceTestSource, testSource } from "./openapi-test.js";
import { toolSource } from "./openapi-tool.js";
import { need, read } from "./project-files.js";
import { agentOf, importPath, srcDirOf, workflowGraph } from "./workflow-graph.js";
import { wire } from "./wire.js";
import type { Changes, FileToWrite } from "./write.js";

export type { OpenApiOptions } from "./openapi-model.js";

/** One operation's files: its DTOs in `dto/` (1 class per file), the tool and the tool's test. */
export function operationFiles(
  dir: string,
  op: OperationModel,
  api: ApiNames,
  baseUrl: string,
  auth: readonly AuthModel[],
): FileToWrite[] {
  const base = `${dir}/tools/${op.names.kebab}`;
  return [
    ...op.classes.map((model) => ({
      path: `${dir}/dto/${dtoFileStem(model.name)}.dto.ts`,
      content: dtoClassSource(model, op.classes),
    })),
    { path: `${base}.tool.ts`, content: toolSource(op, api) },
    { path: `${base}.tool.test.ts`, content: testSource(op, baseUrl, api, auth) },
  ];
}

/** The API's client and its test, side by side. */
export function clientFiles(
  servicePath: string,
  api: ApiNames,
  of: {
    readonly settings: ApiSettings;
    readonly source: string;
    readonly kinds: ReadonlySet<OperationEffect>;
    readonly auth: readonly AuthModel[];
  },
): FileToWrite[] {
  return [
    { path: servicePath, content: serviceSource(api, of.settings, of.source, of.kinds, of.auth) },
    {
      path: servicePath.replace(/\.ts$/, ".test.ts"),
      content: serviceTestSource(api, of.settings.baseUrl, of.auth),
    },
  ];
}

/** The agent with every operation's tool in its `tools`. */
export const wireTools = (
  agent: FileToWrite,
  operations: readonly OperationModel[],
  dir: string,
): FileToWrite =>
  operations.reduce(
    (file, op) =>
      wire(
        file,
        "Agent",
        "tools",
        `${op.names.pascal}Tool`,
        `${op.names.pascal}Tool`,
        importPath(agent.path, `${dir}/tools/${op.names.kebab}.tool.ts`),
      ),
    agent,
  );

/**
 * `agboss generate openapi <name> --url <document> --workflow <name>-workflow --agent <name>-agent`: one tool per
 * operation (input and output DTOs, the request built from them, a test against a stubbed API),
 * one injectable client for the API registered in the workflow's providers, the tools wired into
 * the agent. With `--sync` the client already generated for `<name>` is brought up to date with its document.
 */
export async function planOpenApi(
  root: string,
  name: string,
  options: OpenApiOptions,
): Promise<Changes> {
  if (options.sync === true)
    return (await import("../openapi-sync/sync.js")).planOpenApiSync(root, name, options);
  const url = need(options.url, "--url <OpenAPI document: a file or a URL>", "openapi");
  const graph = workflowGraph(root, options);
  const { module } = graph;
  const dir = srcDirOf(graph);
  const agentPath = agentOf(graph, need(options.agent, "--agent <full name>", "openapi")).path;
  const agent = read(root, agentPath);
  const model = await modelOf(root, name, url, options, existsSync(join(root, dir, "config/app.env.ts")));
  const { api, operations, auth, settings, kinds } = model;
  const servicePath = `${dir}/services/${api.module}.service.ts`;
  const project = projectChanges(root, {
    dir,
    application: options.application,
    auth,
    baseUrl: model.baseUrl,
    kinds,
    agentPath,
    client: { className: api.className, path: servicePath },
  });
  return {
    create: [
      ...project.create,
      ...clientFiles(servicePath, api, { settings, source: url, kinds, auth }),
      ...operations.flatMap((op) => operationFiles(dir, op, api, settings.baseUrl, auth)),
    ],
    modify: [
      ...project.modify,
      wireTools(agent, operations, dir),
      wire(
        module,
        "Workflow",
        "providers",
        api.className,
        api.className,
        importPath(module.path, servicePath),
      ),
    ],
  };
}
