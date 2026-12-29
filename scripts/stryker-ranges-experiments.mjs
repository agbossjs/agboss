/**
 * The shards of online experiments (#1665), three so that each fits the job's time limit: the ring and the statistics with the
 * service, router and monitor; the canary's part in an instance and the shadow runs; the stores with their sticky pins.
 * Every file is mutated whole.
 */
const CONFIG = "vitest.mutation-experiments.config.ts";

/** The statistics, the service, the router and the monitor. */
export function experimentsShard() {
  return {
    configFile: CONFIG,
    mutate: [
      "src/experiments/{types,slot-ring,statistics,evidence,observation,histogram,defaults,evaluator,evaluator-guardrails,evaluator-comparison,evaluator-promotion,verdict,experiment-input,experiment-changes,create-schema,experiment-service,experiment-router,creation-warnings,experiment-monitor,advance,experiment-spend,monitor-report,runnable-watch,readiness,spend-watch,shadow-run,candidate-sets,rollup-hours}.ts",
    ],
  };
}

/** An instance's part: canaries, variant routing and shadow runs. */
export function experimentsRuntimeShard() {
  return {
    configFile: CONFIG,
    mutate: [
      "src/application/{aborted-rows,canary,candidate-application,experiment-calls,experiment-profiles,experiment-readers,experiment-watch,experiment-watching,instance-claims,instance-experiments,left-trees,routed-workflows,shadow-dispatcher,shadow-hold,shadow-runner,tree-places,variant-availability,variant-routing}.ts",
      "src/app/{left-tree,lent-build,queued-shadow,tree-assignment,remote/root-pins}.ts",
      "src/core/observer-filter.ts",
      "src/models/calls/shadow-shed.ts",
    ],
  };
}

/** The experiment stores. */
export function experimentsStoresShard() {
  return {
    configFile: CONFIG,
    mutate: [
      "src/infrastructure/{experiment.repository,experiment-record-text,in-memory-experiment.repository,in-memory-experiment-erase,in-memory-erasure-source,experiment-query,sqlite/{sqlite-experiment.repository,sqlite-erasure-source,sqlite-experiment-rows}}.ts",
    ],
  };
}
