import { marksWaits } from "./queue-fairness.js";
import type { BuildOptions, WorkflowDepsParts } from "../app/app-deps.js";
import { buildApp, type BuiltApp } from "../app/create-app.js";
import type { Class } from "../components/injection.js";
import { childrenFirst } from "../flow/analyse/child-workflow.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import type { GraphDeps } from "../graph/deps.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { startMeshSigner } from "../mesh/mesh-start.js";
import type { applicationPiiMaskOf } from "./application-pii.js";
import type { AssembledApplication } from "./assemble.js";
import { createListed } from "./create-listed.js";
import { releaseAll, startAll } from "./instance-lifecycle.js";

/**
 * Builds every workflow of the application into `built`: every child before its parents (#336: a
 * parent's `configHash` covers its children's deps, read at its build), then `built` in the
 * application's order; a parent compiles its children's graphs from their deps, looked up by class
 * when it runs (#263).
 */
async function buildWorkflows(
  assembled: AssembledApplication,
  options: BuildOptions,
  parts: Omit<WorkflowDepsParts, "childDepsOf">,
  built: BuiltApp[],
  mask: ReturnType<typeof applicationPiiMaskOf>, // each workflow's policies join its union (#1130)
): Promise<void> {
  const { clock } = parts.infrastructure;
  // #1320: the mesh's keys before any handshake; a key that is no Ed25519 key fails the start
  startMeshSigner(assembled, parts.contexts?.application, {
    clock,
    processEnv: options.processEnv ?? process.env,
  });
  const isWaitMarked = marksWaits(assembled.queueFairness);
  const byClass = new Map<Class, GraphDeps<string>>();
  const childDepsOf = (workflow: Class): GraphDeps<string> | undefined => byClass.get(workflow);
  const bundles = new Map(assembled.workflows.map((bundle) => [bundle.graph.type, bundle]));
  for (const type of childrenFirst([...bundles.keys()])) {
    const bundle = bundles.get(type);
    if (bundle === undefined) continue;
    const history = historyOf(assembled, parts.infrastructure);
    const workflow = await buildApp(bundle, options, {
      ...parts,
      ...history,
      childDepsOf,
      isWaitMarked,
    });
    byClass.set(type, workflow.deps);
    built.push(workflow);
    const { pii, config, treeRules: rules } = workflow.deps;
    mask.withWorkflow(pii, { name: config.name, rules });
  }
  const order = [...bundles.keys()];
  built.sort(
    (left, right) => order.indexOf(left.bundle.graph.type) - order.indexOf(right.bundle.graph.type),
  );
  parts.notices?.bind(built);
}

/** The store of the root executions' history, when the application keeps it (#401). */
const historyOf = (assembled: AssembledApplication, infrastructure: Infrastructure) =>
  assembled.executionRecordRetention === undefined
    ? {}
    : { executionHistory: infrastructure.executionHistory };

/** #1615: nothing fires a schedule yet, so an application that counts on one does not start; the scheduler takes this away. */
function refuseUnfiredSchedules({ schedules, componentOptions }: AssembledApplication): void {
  const names = schedules.flatMap((cls) => {
    const meta = componentOptions.scheduleMetaOf(cls);
    return meta?.enabled === true ? [meta.name] : [];
  });
  if (names.length === 0) return;
  throw new ConfigError.Option({
    message: `@Application({ schedules }): ${names.join(", ")} would never fire — this version declares and checks a schedule and has no scheduler; take it out, or give it enabled: false`,
  });
}

/** Builds and starts every workflow of the instance; one that fails to start releases the ones built. */
export async function startWorkflows(
  assembled: AssembledApplication,
  build: {
    readonly options: BuildOptions;
    readonly parts: Omit<WorkflowDepsParts, "childDepsOf">;
    readonly mask: ReturnType<typeof applicationPiiMaskOf>;
    readonly created: unknown[];
  },
  workflows: BuiltApp[],
): Promise<void> {
  refuseUnfiredSchedules(assembled);
  try {
    await buildWorkflows(assembled, build.options, build.parts, workflows, build.mask);
    createListed(assembled, workflows);
    await startAll(build.created, workflows, build.parts.ownBuild);
  } catch (error) {
    await releaseAll(workflows);
    throw error;
  }
}
