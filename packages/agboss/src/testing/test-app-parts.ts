import { executionControlOf, type ExecutionControl } from "../app/execution-control.js";
import type { BuiltApp } from "../app/create-app.js";
import type { AnyTenantApp, ExecutionOutput } from "../app/types.js";
import type { HoldCommands } from "../app/hold-types.js";
import type { BuiltApplication } from "../application/create-app.js";
import type { Class, Resolved, Token } from "../components/injection.js";
import { definedOf } from "../infrastructure/clock.js";
import type { TestEnvironment } from "./environment.js";
import { withBlockedNetwork } from "./network-guard.js";
import { agentSlice } from "./agent-run.js";
import { arbiterSlice, isArbiterOf } from "./arbiter-slice.js";
import { TestSetupError } from "./errors.js";
import { toolNameOf } from "./script.js";
import { TenantOperation } from "../app/tenant-gate.js";
import type { TenantContext } from "../flow/context/tenant-context.js";
import {
  actionSlice,
  routerSlice,
  sliceTenantOf,
  toolSlice,
  type TestRunOptions,
} from "./slices.js";
import type { TestApp } from "./test-app.js";

/** `resolve` and `get`: what the built app's container holds for a token (a class, a value, an env dictionary). */
export const resolvingOf = (readyApp: () => AnyTenantApp): Pick<TestApp, "resolve" | "get"> => ({
  resolve: (token) => readyApp().resolve(token),
  get: <TToken extends Token>(token: TToken): Resolved<TToken> =>
    readyApp().resolve(token as Class) as Resolved<TToken>,
});

/** The built app's execution control (#807), reached once the app is built. */
export function forwardedControlOf(readyApp: () => AnyTenantApp): ExecutionControl {
  const control = (): ExecutionControl =>
    definedOf(executionControlOf(readyApp()), "a built application has its execution control");
  return {
    cancelExecution: (request) => control().cancelExecution(request),
    executionStateOf: (tree) => control().executionStateOf(tree),
    claimExecutionId: (identity) => control().claimExecutionId(identity),
  };
}

/** Rethrows what the test must see: a reported failure wins over the run's own error. */
export async function checked<T>(environment: TestEnvironment, work: () => Promise<T>): Promise<T> {
  let value: T;
  try {
    value = await withBlockedNetwork(environment.networkPolicy, work);
  } catch (error) {
    throw environment.book.takeFailure() ?? error;
  }
  const failure = environment.book.takeFailure();
  if (failure !== undefined) throw failure;
  return value;
}

/** The output a call gave, kept as the last one the test saw: the pause `answerPause` answers. */
export function remembered<TOutput extends ExecutionOutput>(
  environment: TestEnvironment,
  output: TOutput,
): TOutput {
  environment.lastOutput = output;
  return output;
}

/** The workflow of the application a component is in (its first, for a shared one); else the first. */
export function workflowWith(built: BuiltApplication, component: Class): BuiltApp {
  const found =
    built.workflows.find((workflow) =>
      [...workflow.bundle.graph.nodes.values()].some((node) => node.component === component),
    ) ?? built.workflows[0];
  // the assembly rejects an application without workflows
  if (found === undefined)
    throw new TestSetupError({ message: "the application has no workflows" });
  return found;
}

/** The workflow of the application whose agents use a tool of this class. */
export function workflowWithTool(built: BuiltApplication, tool: Class): BuiltApp {
  const name = toolNameOf(tool);
  return (
    built.workflows.find((workflow) => workflow.app.hasTool(name)) ?? workflowWith(built, tool)
  );
}

/** The tenant check of a component's call (the call's, else the suite's). */
type TenantCall = [BuiltApp, TenantOperation, TestRunOptions | undefined];
type TenantCheck = (...call: TenantCall) => TenantContext;

/** The agent on its own: its reply to an input, and its prompt. */
const agentRunsOf = (
  environment: TestEnvironment,
  built: () => Promise<BuiltApplication>,
  tenantFor: TenantCheck,
): Pick<TestApp, "runAgent" | "renderAgentPrompt"> => {
  const agentOf = async (agent: Class, options: TestRunOptions | undefined) => {
    const app = workflowWith(await built(), agent);
    tenantFor(app, TenantOperation.RunAgent, options);
    return agentSlice(app, agent, (key) => environment.book.isScripted(key));
  };
  return {
    runAgent: (agent, task, options) =>
      checked(environment, async () =>
        (await agentOf(agent, options)).replyWith(task, options?.tenant ?? environment.tenant, {
          ...options,
          execution: options?.execution ?? environment.execution,
        }),
      ),
    renderAgentPrompt: (agent, input, options) =>
      checked(environment, async () =>
        (await agentOf(agent, options)).renderPrompt(input, options?.tenant ?? environment.tenant),
      ),
  };
};

/** One component on its own (`app.runAgent(X, …)`, `app.runRouter(R, …)`, `app.runTool(T, …)`). */
export const slicesOf = (
  environment: TestEnvironment,
  built: () => Promise<BuiltApplication>,
): Pick<
  TestApp,
  "runAction" | "runAgent" | "renderAgentPrompt" | "runRouter" | "runTool" | "runArbiter"
> => {
  const tenantFor: TenantCheck = (app, operation, options) =>
    sliceTenantOf(app, environment.assembled.hasTenantContext, operation, {
      call: options?.tenant,
      suite: environment.tenant,
    });
  return {
    ...agentRunsOf(environment, built, tenantFor),
    runAction: (action, input, options) =>
      checked(environment, async () => {
        const app = workflowWith(await built(), action);
        const tenant = tenantFor(app, TenantOperation.RunAction, options);
        return actionSlice(app, action).run(input, tenant);
      }),
    runRouter: (router, input, options) =>
      checked(environment, async () => {
        const app = workflowWith(await built(), router);
        tenantFor(app, TenantOperation.RunRouter, options);
        return routerSlice(app, router).routeTo(input);
      }),
    runArbiter: (arbiter, target, answer, options) =>
      checked(environment, async () => {
        const all = await built();
        const app =
          all.workflows.find((w) => isArbiterOf(w, arbiter)) ?? workflowWith(all, arbiter);
        const tenant = tenantFor(app, TenantOperation.RunArbiter, options);
        return arbiterSlice(app, arbiter).judge(target, answer, tenant);
      }),
    runTool: (tool, input, options) =>
      checked(environment, async () => {
        const app = workflowWithTool(await built(), tool);
        const tenant = tenantFor(app, TenantOperation.RunTool, options);
        return toolSlice(app, tool).invoke(input, tenant);
      }),
  };
};

/**
 * What answers during and after `close()` too: the probes (an orchestrator asks while the app
 * stops), the audit log (#501: a test reads a stopped zombie's) and the outbound calls (#505: an
 * operator reads them after the instance stopped).
 */
export const probesOf = (
  environment: TestEnvironment,
  probed: () => Promise<BuiltApplication>,
): Pick<
  TestApp,
  | "checkLiveness"
  | "checkReadiness"
  | "auditLogOf"
  | "outboundCallsOf"
  | "pendingOutboundCallsOf"
  | "listPauses"
  | keyof HoldCommands<unknown>
  | "getStatusHistory"
  | "readClusterDemand"
  | "recordFeedback"
> => ({
  recordFeedback: (request) =>
    checked(environment, async () => (await probed()).app.recordFeedback(request)),
  listHeld: (query) => checked(environment, async () => (await probed()).app.listHeld(query)),
  liftHold: (command) => checked(environment, async () => (await probed()).app.liftHold(command)),
  cancelHeld: (command) =>
    checked(environment, async () => (await probed()).app.cancelHeld(command)),
  readClusterDemand: (options) =>
    checked(environment, async () => (await probed()).app.readClusterDemand(options)),
  getStatusHistory: (threadId, options) =>
    checked(environment, async () => (await probed()).app.getStatusHistory(threadId, options)),
  checkLiveness: () => checked(environment, async () => (await probed()).app.checkLiveness()),
  checkReadiness: () => checked(environment, async () => (await probed()).app.checkReadiness()),
  auditLogOf: (tree) => checked(environment, async () => (await probed()).app.auditLogOf(tree)),
  outboundCallsOf: (tree) =>
    checked(environment, async () => (await probed()).app.outboundCallsOf(tree)),
  pendingOutboundCallsOf: (query) =>
    checked(environment, async () => (await probed()).app.pendingOutboundCallsOf(query)),
  listPauses: (query) => checked(environment, async () => (await probed()).app.listPauses(query)),
});

/** `execute` and `resume`: the call, its output kept as the test's last one (`answerPause` answers its pause). */
export const runsOf = (
  environment: TestEnvironment,
  built: () => Promise<BuiltApplication>,
): Pick<TestApp, "execute" | "resume"> => ({
  execute: (start, input, ...options) =>
    checked(environment, async () => {
      const call = withSuiteTenant(environment, options);
      return remembered(environment, await (await built()).app.execute(start, input, ...call));
    }),
  resume: (request, options): Promise<ExecutionOutput> =>
    checked(environment, async () =>
      remembered(environment, await (await built()).app.resume(request, options)),
    ),
});

/**
 * The call's options with the test's tenant and execution values (`testWith(App, { tenant, execution })`)
 * where the call names none.
 */
export function withSuiteTenant<TOptions extends readonly unknown[]>(
  environment: TestEnvironment,
  options: TOptions,
): TOptions {
  const { tenant, execution } = environment;
  const [first] = options as readonly (Readonly<Record<string, unknown>> | undefined)[];
  const defaults = {
    ...(tenant === undefined || first?.tenant !== undefined ? {} : { tenant }),
    ...(execution === undefined || first?.execution !== undefined ? {} : { execution }),
  };
  if (Object.keys(defaults).length === 0) return options;
  return [{ ...first, ...defaults }] as unknown as TOptions;
}
