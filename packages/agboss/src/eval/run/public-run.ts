import type { TracerProvider } from "@opentelemetry/api";
import type { TracingAdapter } from "../../tracing/types.js";
import type { BuildApplicationOptions } from "../../application/create-app.js";
import type { ProfileSelection } from "../../config/profile-names.js";
import type { Class } from "../../components/injection.js";
import type { ChaosOptions } from "../chaos/chaos-failure.js";
import type { EvalRunMode, EvalRunReport } from "./report.js";
import { builtForEvalOf } from "./attempt-isolation.js";
import type { Usd } from "../../units/index.js";
import { budgetOf } from "./spend-meter.js";
import { runSuiteOn, type EvalRunOptions } from "./run-suite.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { evalSuiteOf } from "../suite/eval-suite.decorator.js";
import type { NodeRunOptions, NodeRunSeams } from "./node-types.js";

/** What a run is refused with when a component would reach a store of the application. */
export { EvalStoreError } from "./store-not-isolated-error.js";

/**
 * `runEvalSuite(Application, Suite, options?)` (#1328d, `@agboss/core/eval`): the suite run in code,
 * as `agboss eval run` runs it — the application built as `createApp` builds it, every case run
 * `runs` times, the artifact returned and the application closed.
 */

/** What a run of a suite takes. */
export interface RunEvalSuiteOptions {
  /** The profiles the application is built with (`--profile`): `"economy"`, `["prod", "economy"]`. */
  readonly profile?: ProfileSelection | undefined;
  /** How many times each case is planned to run — the k of pass@k and pass^k; default: the suite's `runs`, else 1 (3 in `StabilityMeasurement`). */
  readonly runs?: number;
  /** `FastGate` (default) stops a case at its first failure; `StabilityMeasurement` runs everything planned (#864). */
  readonly mode?: EvalRunMode;
  /** `--chaos`: failures injected into the candidate's model calls, never into a judge's. */
  readonly chaos?: ChaosOptions;
  /** Every case's `variants` run too, as the check `metamorphic`; default: no in `FastGate`, yes in `StabilityMeasurement`. */
  readonly metamorphic?: boolean;
  /** Where the run's spans go; the application closes an adapter it was given. */
  readonly tracerProvider?: TracerProvider | TracingAdapter;
  /** The process environment: model provider keys, MCP servers, stores. Default `process.env`. */
  readonly processEnv?: NodeJS.ProcessEnv;
  /** What the whole run may spend (`--max-spend`, `--max-tokens`): the runs left are skipped once one is reached (#884). */
  readonly maxSpendUsd?: Usd;
  readonly maxTokens?: number;
  /** The folder the suite's cassettes are read from (the suite file's); default the working directory. */
  readonly suiteDir?: string;
}

/** The profile as the report's header names it: layers joined with `+`. */
const profileTextOf = (profile: ProfileSelection | undefined): string | undefined =>
  profile === undefined ? undefined : typeof profile === "string" ? profile : profile.join("+");

/** What every run of a suite takes of the options of `runEvalSuite`. */
const runOptionsOf = (options: RunEvalSuiteOptions): EvalRunOptions => ({
  ...(options.runs === undefined ? {} : { runs: options.runs }),
  ...(options.mode === undefined ? {} : { mode: options.mode }),
  ...(options.metamorphic === undefined ? {} : { metamorphic: options.metamorphic }),
  ...(options.suiteDir === undefined ? {} : { suiteDir: options.suiteDir }),
  ...budgetOf(options),
});

/** What a run of a node suite takes of the options of `runEvalSuite`. */
function nodeOptionsOf(
  options: RunEvalSuiteOptions & { readonly seams?: NodeRunSeams | undefined },
): NodeRunOptions {
  return {
    ...runOptionsOf(options),
    ...(options.seams?.script === undefined ? {} : { seams: { script: options.seams.script } }),
  };
}

/** What the application of a workflow suite is built with. */
function buildOptionsOf(
  options: RunEvalSuiteOptions & { readonly seams?: Pick<BuildApplicationOptions, "gateway"> },
): BuildApplicationOptions {
  return {
    ...(options.seams?.gateway === undefined ? {} : { gateway: options.seams.gateway }),
    ...(options.chaos === undefined ? {} : { chaos: options.chaos }),
    profile: options.profile,
    ...(options.tracerProvider === undefined ? {} : { tracerProvider: options.tracerProvider }),
    ...(options.processEnv === undefined ? {} : { processEnv: options.processEnv }),
  };
}

/** `runEvalSuite` with the model gateway (and the other seams of the internal build path) replaced: a test's scripted models (`@agboss/core/internal`). */
export async function runEvalSuiteWith(
  application: Class,
  suite: Class,
  options: RunEvalSuiteOptions & {
    readonly seams?: Pick<BuildApplicationOptions, "gateway"> & NodeRunSeams;
  } = {},
): Promise<EvalRunReport> {
  // a suite of one node runs the node alone: no application is built, no store opened (#862)
  if (evalSuiteOf(suite)?.target !== undefined)
    return (await lazyLoad(import("./node-run.js"))).runNodeSuite(
      application,
      suite,
      nodeOptionsOf(options),
    );
  const built = await builtForEvalOf(
    application,
    buildOptionsOf(options),
    evalSuiteOf(suite)?.name,
  );
  try {
    const profile = profileTextOf(options.profile);
    return await runSuiteOn(built, suite, {
      ...runOptionsOf(options),
      ...(profile === undefined ? {} : { profile }),
      ...(options.chaos === undefined ? {} : { chaos: options.chaos }),
    });
  } finally {
    await built.app.close();
  }
}

/** Runs `suite` on a new instance of `application`, closed after the run. */
export const runEvalSuite = (
  application: Class,
  suite: Class,
  options: RunEvalSuiteOptions = {},
): Promise<EvalRunReport> => runEvalSuiteWith(application, suite, options);
