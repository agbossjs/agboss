import { DryRunScope, inDryRun, resolvedDryRun } from "../app/dry-run-scope.js";
import type { SimulatedExecutionOutput } from "../app/simulate-types.js";
import type { ExecutionOptions, ExecutionOutput } from "../app/types.js";
import type { Clock } from "../infrastructure/clock.js";
import type { DryRunHost } from "./dry-run-host.js";

/**
 * One execution as a dry run (#1620, ADR-0046): the scope is entered around the whole run — the
 * branches and children it launches inherit it — and nothing the run does reaches a durable store or
 * the outside; its `SimulationReport` (every payload masked) comes back on the result. A dry run that
 * throws throws as it is: its report is of an execution that returned.
 */
export async function executedDry<TOutput>(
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
  return { ...result, simulation: await scope.report() } as SimulatedExecutionOutput<TOutput>;
}
