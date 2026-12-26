import { definedOf, DryRunScope, inDryRun, resolvedDryRun } from "../app/dry-run-scope.js";
import type {
  AnyTenantApp,
  ExecutionOptions,
  ExecutionOutput,
  WorkflowExecutionOutput,
} from "../app/types.js";
import type {
  SimulatedExecutionOutput,
  SimulateOptions,
  SimulateOptionsArgs,
} from "../app/simulate-types.js";
import type {
  ExecutionInputOf,
  ExecutionOptionsArgs,
  ExecutionOutputOf,
} from "../flow/generated-types.js";
import type { Class } from "../components/injection.js";
import type { Clock } from "../infrastructure/clock.js";
import { forkRunOf } from "../run/fork-run.js";
import type { DryRunHost } from "./dry-run-host.js";

/**
 * One execution as a dry run (#1620, ADR-0046): the scope is entered around the whole run — the
 * branches and children it launches inherit it — and nothing the run does reaches a durable store or
 * the outside; its `SimulationReport` (every payload masked) comes back on the result. A dry run that
 * throws throws as it is: its report is of an execution that returned.
 */
async function executedDry<TOutput>(
  host: DryRunHost | undefined,
  clock: Clock,
  options: ExecutionOptions,
  run: (options: ExecutionOptions) => Promise<ExecutionOutput<TOutput>>,
): Promise<SimulatedExecutionOutput<TOutput>> {
  if (host === undefined)
    throw new TypeError("a dry run needs an application instance: this app was not built with one");
  const { dryRun, ...call } = options;
  const now = () => clock.now();
  const replay = forkRunOf(call.configurable)?.replay;
  const scope = new DryRunScope(host.owner, resolvedDryRun(dryRun), host.overlays, now, replay);
  const result = await inDryRun(scope, () => run(call));
  return { ...result, simulation: await scope.report() };
}

/**
 * `execute` and `simulate` of an application instance (#1620): a call with `dryRun` is a dry run of the workflow
 * its start belongs to (`routed`), `simulate` is that call with the dry run's options beside the call's.
 */
export function dryRunCallsOf(
  surface: { readonly dryRun?: DryRunHost | undefined; readonly clock: Clock },
  routed: (start: Class) => Pick<AnyTenantApp, "execute">,
  settled: <TResult>(call: () => Promise<TResult>) => Promise<TResult>,
): Pick<AnyTenantApp, "execute" | "simulate"> {
  const runOf =
    <TOutput>(start: Class, input: unknown) =>
    (call: ExecutionOptions | undefined): Promise<ExecutionOutput<TOutput>> =>
      (routed(start).execute as RoutedExecute)<TOutput>(start, input, call);
  const execute = async <TStart extends Class>(
    start: TStart,
    input: ExecutionInputOf<InstanceType<TStart>>,
    ...options: ExecutionOptionsArgs<InstanceType<TStart>>
  ): Promise<WorkflowExecutionOutput<TStart>> =>
    settled(async () => {
      const run = runOf<ExecutionOutputOf<InstanceType<TStart>>>(start, input);
      const [given] = options as [ExecutionOptions | undefined];
      const result =
        given?.dryRun === undefined || given.dryRun === false
          ? await run(given)
          : await executedDry(surface.dryRun, surface.clock, given, run);
      return result as WorkflowExecutionOutput<TStart>;
    });
  const simulate = async <TStart extends Class>(
    start: TStart,
    input: ExecutionInputOf<InstanceType<TStart>>,
    ...options: SimulateOptionsArgs<InstanceType<TStart>>
  ): Promise<SimulatedExecutionOutput<ExecutionOutputOf<InstanceType<TStart>>>> =>
    settled(async () => {
      const [given] = options as [(SimulateOptions & ExecutionOptions) | undefined];
      const { onUnstubbedWrite, pausePolicy, mocks, ...call } = given ?? {};
      const dryRun = definedOf({ onUnstubbedWrite, pausePolicy, mocks });
      return executedDry(
        surface.dryRun,
        surface.clock,
        { ...call, dryRun },
        runOf<ExecutionOutputOf<InstanceType<TStart>>>(start, input),
      );
    });
  return { execute, simulate };
}

/** `execute` as the routed workflow's app takes it: its options one optional argument. */
export type RoutedExecute = <TOutput>(
  start: Class,
  input: unknown,
  options: ExecutionOptions | undefined,
) => Promise<ExecutionOutput<TOutput>>;
