import { ExecutionStatus } from "../../app/types.js";
import { requireApplication } from "../../application/application.js";
import type { Class, ServiceEntry } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { EvalCase } from "../suite/cases.js";
import { ToolEvalMode, type EvalGiven } from "../suite/node-case.js";
import { nodeKindOf } from "../suite/node-suite-rules.js";
import { givenInstantOf } from "./node-boundaries.js";
import { decisionOf, givenOf, moduleOptionsOf, vcrOf, workflowOfRouter } from "./node-setup.js";
import { guardedContainer, withoutListedStores, type TakenOut } from "./listed-stores.js";
import { bindingsOf } from "../../testing/services.js";
import { blockUnanswered, scriptGiven, type NodeBoundaries } from "./node-given.js";
import type { NodeContext, NodeOutcome } from "./node-types.js";
import type { AgentRunner } from "../../testing/test-agent.js";
import type { ModuleHooks, TestModule } from "../../testing/test-module.js";
import { ranToolNames } from "./trajectory.js";

/**
 * One run of one input through a node, in a module of its own (#862): `testAgent` for an agent,
 * `testModule` over the workflow that has the router for a router — each closed after the run, so
 * nothing a run left behind reaches the next (TODO #884: isolation across attempts).
 */

type OwnOptions = NodeBoundaries & { readonly modelProvider?: Class };

/** The module of a node as an attempt has it (#1609): none of the stores its workflow lists, nor a container that reaches one. */
function withoutStoresHooks(sandbox: readonly ServiceEntry[] | undefined): ModuleHooks {
  const { values, replacements } = bindingsOf(sandbox);
  let taken: TakenOut | undefined;
  return {
    assembled: (given) => {
      const without = withoutListedStores(given, undefined, { overrides: values, replacements });
      taken = without.taken;
      return without.assembled;
    },
    container: (options) => (taken === undefined ? options : guardedContainer(options, taken)),
  };
}

/** The node's module: an agent alone, or the workflow that has the router. */
async function openNode(ctx: NodeContext, target: Class, own: OwnOptions) {
  const { application, meta } = ctx;
  const { modelProvider } = requireApplication(application, "runNodeSuite").options;
  const isAgent = nodeKindOf(meta) === ComponentKind.Agent;
  // an agent runs on its own provider; a router's workflow keeps the application's, the router's own listed beside it
  const provider = isAgent ? (own.modelProvider ?? modelProvider) : modelProvider;
  const components = own.modelProvider === undefined ? [] : [own.modelProvider];
  const shared = {
    ...moduleOptionsOf(application),
    ...(provider === undefined ? {} : { modelProvider: provider }),
    ...(meta.sandbox === undefined ? {} : { services: meta.sandbox }),
    ...vcrOf(meta, ctx.baseDir),
  };
  const hooks = withoutStoresHooks(meta.sandbox);
  if (isAgent) {
    const { openAgent } = await lazyLoad(import("../../testing/open-agent.js"));
    return openAgent(target, { ...shared, components }, hooks);
  }
  const workflow = workflowOfRouter(application, target);
  if (workflow === undefined)
    throw new Error(
      `eval.unknown-target: router ${target.name} is no node of a workflow of the application`,
    );
  const { openModule } = await lazyLoad(import("../../testing/test-module.js"));
  const { TEST_RUNNER_BUDGETS } = await lazyLoad(import("../../testing/default-budgets.js"));
  return openModule(
    {
      budgets: TEST_RUNNER_BUDGETS,
      ...shared,
      components: [workflow, ...(provider === undefined ? [] : [provider]), ...components],
    },
    hooks,
  );
}

type OpenedNode = Awaited<ReturnType<typeof openNode>>;

/** Moves the node's clock to `given.now`; never backwards. */
async function startClockAt(node: OpenedNode, given: EvalGiven | undefined): Promise<void> {
  const at = givenInstantOf(given);
  if (at === undefined) return;
  const ahead = at.getTime() - node.clock.now().getTime();
  if (ahead < 0)
    throw new Error("eval.given-now-invalid: given.now is before the node's clock starts");
  if (ahead > 0) await node.clock.advance(ahead as never);
}

/** The agent's answer, tools and spend of one call. */
async function agentOutcome(
  node: OpenedNode,
  call: { readonly input: unknown; readonly written: EvalCase },
): Promise<NodeOutcome> {
  const runner = node as AgentRunner;
  const { written } = call;
  const ran = await runner.run(call.input as never, {
    tenant: written.tenant as never,
    execution: written.execution as never,
  });
  const answer = ran.answer ?? ran.output;
  return {
    observed: {
      status: ExecutionStatus.Finished,
      ...(ran.variant === undefined ? {} : { finish: ran.variant }),
      route: [],
      decision: decisionOf(ran.variant, answer),
      tools: ranToolNames(ran.toolCalls),
    },
    toolCalls: ran.toolCalls,
    answer,
    spentUsd: ran.spend.totalUsd,
    spentTokens: ran.spend.totalTokens,
  };
}

/** The route the router took, and its spend. */
async function routerOutcome(
  node: OpenedNode,
  call: { readonly target: Class; readonly input: unknown; readonly written: EvalCase },
): Promise<NodeOutcome> {
  const module = node as TestModule;
  const ran = await module.runRouter(call.target, call.input as string, {
    tenant: call.written.tenant as never,
  });
  const route = nameOf(ran.output);
  return {
    observed: {
      status: ExecutionStatus.Finished,
      route: [route],
      decision: `route:${route}`,
      tools: [],
    },
    toolCalls: [],
    answer: route,
    spentUsd: ran.spend.totalUsd,
    spentTokens: ran.spend.totalTokens,
  };
}

/** The run's failure when a tool nothing answered for was called. */
function unstubbedFailure(unstubbed: readonly string[]): Error | undefined {
  if (unstubbed.length === 0) return undefined;
  const names = [...new Set(unstubbed)].join(", ");
  return new Error(
    `eval.boundary-unstubbed: ${names} called with no answer given (ToolEvalMode.Mock)`,
  );
}

/** Scripts the node: the test's models, the case's `given`, the tools nothing answers for (Mock), the clock. */
async function prepareNode(
  ctx: NodeContext,
  node: OpenedNode,
  prepared: { readonly written: EvalCase; readonly own: OwnOptions; readonly unstubbed: string[] },
): Promise<void> {
  const { written, own, unstubbed } = prepared;
  const given = givenOf(ctx.meta, written, ctx.baseDir);
  ctx.seams?.script?.(node, written);
  const answered = scriptGiven(node, given);
  if ((ctx.meta.toolEvalMode ?? ToolEvalMode.Mock) === ToolEvalMode.Mock)
    await blockUnanswered(node, own, answered, unstubbed);
  await startClockAt(node, given);
}

/** Runs one input through the node in a module of its own; the module is closed, its leftovers failing the run. */
export async function runNode(
  ctx: NodeContext,
  written: EvalCase,
  input: unknown,
): Promise<NodeOutcome> {
  const { target } = ctx.meta;
  if (target === undefined) throw new Error("runNodeSuite: a suite of a workflow");
  const own = (declarationOf(target)?.options ?? {}) as OwnOptions;
  const node = await openNode(ctx, target, own);
  const unstubbed: string[] = [];
  try {
    await prepareNode(ctx, node, { written, own, unstubbed });
    const call = { input, written };
    const outcome =
      nodeKindOf(ctx.meta) === ComponentKind.Agent
        ? await agentOutcome(node, call)
        : await routerOutcome(node, { ...call, target });
    const failure = unstubbedFailure(unstubbed);
    if (failure !== undefined) throw failure;
    await node.close();
    return outcome;
  } catch (error) {
    // the module is closed on the way out; what a script left over never hides the run's own failure
    await node.close().catch(() => undefined);
    throw error;
  }
}
