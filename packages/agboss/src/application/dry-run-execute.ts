import { DryRunScope, inDryRun, resolvedDryRun } from "../app/dry-run-scope.js";
import type { SimulatedExecutionOutput } from "../app/simulate-types.js";
import type { AnyTenantApp, ExecutionOptions, ExecutionOutput } from "../app/types.js";
import type { SimulateOptions } from "../app/simulate-types.js";
import type { Class } from "../components/injection.js";
import type { Clock } from "../infrastructure/clock.js";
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
  const scope = new DryRunScope(host.owner, resolvedDryRun(dryRun), host.overlays, () =>
    clock.now(),
  );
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
    (start: Class, input: unknown) =>
    (call: ExecutionOptions | undefined): Promise<ExecutionOutput> =>
      (routed(start).execute as RoutedExecute)(start, input, call);
  const execute: AnyTenantApp["execute"] = async (start, input, ...options) =>
    settled(async () => {
      const run = runOf(start, input);
      const [given] = options as [ExecutionOptions | undefined];
      if (given?.dryRun === undefined || given.dryRun === false) return run(given);
      return executedDry(surface.dryRun, surface.clock, given, run);
    });
  const simulate: AnyTenantApp["simulate"] = async (start, input, ...options) =>
    settled(async () => {
      const [given] = options as [(SimulateOptions & ExecutionOptions) | undefined];
      const { onUnstubbedWrite, pausePolicy, mocks, ...call } = given ?? {};
      const dryRun = {
        ...(onUnstubbedWrite === undefined ? {} : { onUnstubbedWrite }),
        ...(pausePolicy === undefined ? {} : { pausePolicy }),
        ...(mocks === undefined ? {} : { mocks }),
      };
      return executedDry(surface.dryRun, surface.clock, { ...call, dryRun }, runOf(start, input));
    });
  return { execute, simulate };
}

/** `execute` as the routed workflow's app takes it: its options one optional argument. */
type RoutedExecute = (
  start: Class,
  input: unknown,
  options: ExecutionOptions | undefined,
) => Promise<ExecutionOutput>;
