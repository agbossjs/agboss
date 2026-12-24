import { planAgent, planRouter, planWorkflowFinish, planWorkflowStart } from "./generate-flow.js";
import { planArbiter } from "./generate-arbiter.js";
import { ScaffoldUsageError } from "./errors.js";
import {
  planAction,
  planGuardrail,
  planJudge,
  planPiiPolicy,
  planService,
} from "./generate-components.js";
import { planChannel, planEvalSuite } from "./generate-bound.js";
import { planMcp, planRag, planTool } from "./generate-parts.js";
import { planOpenApi } from "./openapi.js";
import { planNewWorkflow } from "./generate-workflow.js";
import { draftTestFile } from "./test-drafts.js";
import { placeTests } from "./test-location.js";
import type { Changes, FileToWrite } from "./write.js";

export const KINDS = [
  "workflow",
  "workflow-start",
  "workflow-finish",
  "agent",
  "router",
  "arbiter",
  "tool",
  "mcp",
  "rag",
  "openapi",
  "action",
  "service",
  "channel",
  "guardrail",
  "pii-policy",
  "judge",
  "eval-suite",
] as const;
export type Kind = (typeof KINDS)[number];

/** Single-letter / short aliases for `agboss generate <kind>` (`agboss g a`, `agboss g t`, …). */
export const KIND_ALIASES: Readonly<Record<string, Kind>> = {
  w: "workflow",
  ws: "workflow-start",
  wf: "workflow-finish",
  a: "agent",
  r: "router",
  ar: "arbiter",
  t: "tool",
  m: "mcp",
  oa: "openapi",
};

export interface GenerateOptions {
  /** The workflow a part goes into, by its full name (`desk-workflow`). */
  readonly workflow?: string | undefined;
  /** The application module; default `"agboss": { "application" }` of package.json. */
  readonly application?: string | undefined;
  readonly agent?: string | undefined;
  readonly description?: string | undefined;
  /** `workflow`: what it starts as; `reflection` is the only one with a name (the parser holds it to that). */
  readonly template?: string | undefined;
  readonly dir?: string | undefined;
  readonly command?: string | undefined;
  readonly tool?: string | undefined;
  readonly folder?: string | undefined;
  readonly url?: string | undefined;
  readonly operations?: string | undefined;
  /** `openapi`: the request header that carries an operation's idempotency key. */
  readonly idempotencyHeader?: string | undefined;
  /** `openapi`: the longest a call of the generated client may take, in milliseconds. */
  readonly timeout?: string | undefined;
  /** `openapi`: how the client authenticates (`auto`: from the document). */
  readonly auth?: string | undefined;
  /** `openapi`: re-synchronize an existing integration with its document. */
  readonly sync?: boolean | undefined;
  /** `channel`: the `@ToolApproval` / `@ExternalTask` class it serves. */
  readonly target?: string | undefined;
}

const PLANS: Readonly<
  Record<Kind, (root: string, name: string, o: GenerateOptions) => Changes | Promise<Changes>>
> = {
  workflow: planNewWorkflow,
  "workflow-start": planWorkflowStart,
  "workflow-finish": planWorkflowFinish,
  agent: planAgent,
  router: planRouter,
  arbiter: planArbiter,
  tool: planTool,
  mcp: planMcp,
  rag: planRag,
  openapi: (root, name, o) => planOpenApi(root, name, o),
  action: planAction,
  service: planService,
  channel: planChannel,
  guardrail: planGuardrail,
  "pii-policy": planPiiPolicy,
  judge: planJudge,
  "eval-suite": planEvalSuite,
};

/**
 * `agboss generate <kind> <name>`: what to create and which existing files to rewire — `<name>` is
 * the full name (`billing-agent`, #268 AC8), the workflow named by `--workflow <full name>` found in
 * the application, tests placed where the project's vitest config looks (#197).
 */
export async function planGenerate(
  kind: string,
  name: string,
  options: GenerateOptions,
  root: string,
): Promise<Changes> {
  const resolved = KIND_ALIASES[kind] ?? kind;
  if (!(KINDS as readonly string[]).includes(resolved))
    throw new ScaffoldUsageError(`Unknown kind "${kind}" — one of: ${KINDS.join(", ")}`);
  if (options.template !== undefined && resolved !== "workflow")
    throw new ScaffoldUsageError(`--template belongs to generate workflow, not to ${resolved}`);
  const plan = await PLANS[resolved as Kind](root, name, options);
  return { ...plan, create: placeTests(root, withDrafts(plan.create)), modify: plan.modify };
}

/** The decorator each kind of generated file carries, by its file name. */
const DECORATOR_OF_SUFFIX: readonly (readonly [string, string])[] = [
  [".agent.ts", "Agent"],
  [".router.ts", "Router"],
  [".arbiter.ts", "Arbiter"],
  [".mcp-tool.ts", "Tool"],
];

/**
 * A draft test (#998) for every generated behavioural component the plan brings no test for: a file of
 * `todo`s, so the project gate says it is not tested yet, never a test that passes by itself.
 */
function withDrafts(files: readonly FileToWrite[]): FileToWrite[] {
  const drafts = files.flatMap((file) => {
    const decorator = DECORATOR_OF_SUFFIX.find(([suffix]) => file.path.endsWith(suffix))?.[1];
    const className = /export class (\w+)/u.exec(file.content)?.[1];
    const test = file.path.replace(/\.ts$/u, ".test.ts");
    if (
      decorator === undefined ||
      className === undefined ||
      files.some((one) => one.path === test)
    )
      return [];
    return [draftTestFile(test, file.path, [{ className, decorator }])];
  });
  return [...files, ...drafts];
}
