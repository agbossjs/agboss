import { ExecutionRole } from "../app/execution-role.js";
import {
  DeploySeverity,
  DeployTarget,
  type DeployFacts,
  type DeployProblem,
  type DeployRole,
} from "./deploy-model.js";
import type { DeployRequest, DeployWorkload, GeneratedFile } from "./generate-types.js";
import type { KedaWakeQuery } from "./keda-queries.js";
import { yamlOf, type YamlValue } from "./yaml-emit.js";

/**
 * The autoscaler of `agboss deploy generate --keda` (#1617, #786): a KEDA `ScaledObject` that asks the application's own
 * database, with the query of its driver, whether work needs a worker — the one thing that still can at zero instances.
 */

/** What a scaler calls the work one instance is added for, and the parameter its connection string comes in. */
const SCALER_FIELDS: Readonly<
  Record<KedaWakeQuery["scaler"], { readonly target: string; readonly connection: string }>
> = {
  postgresql: { target: "targetQueryValue", connection: "connection" },
  mysql: { target: "queryValue", connection: "connectionString" },
  mongodb: { target: "queryValue", connection: "connectionString" },
};

/** The work an instance is added for when the application caps no steps: a number to change, not a measure. */
const WORK_PER_INSTANCE = 10;
/** KEDA's own default, written out: how long no work is seen before the pool goes to zero. */
const COOLDOWN_SECONDS = 300;
const CONNECTION_KEY = "connection-string";

const secretNameOf = (applicationObject: string): string => `${applicationObject}-database`;

/** Whether KEDA scales the workload: the one that runs the background duties. */
export const isScaledByKeda = (request: DeployRequest, role: DeployRole): boolean =>
  request.keda === true && (role === ExecutionRole.All || role === ExecutionRole.Worker);

/** The replicas at rest of one workload: the autoscaler rests the one it wakes, and nothing wakes another one. */
export const restingReplicasOf = (request: DeployRequest, role: DeployRole): number =>
  request.keda !== true || isScaledByKeda(request, role)
    ? request.minReplicas
    : Math.max(1, request.minReplicas);

/** Why no autoscaler can be written: the platform has no KEDA, or the driver gives no query. */
export function kedaProblemsOf(
  facts: DeployFacts,
  request: DeployRequest,
): readonly DeployProblem[] {
  if (request.keda !== true) return [];
  if (request.target === DeployTarget.Kubernetes && facts.wakeQuery !== undefined) return [];
  const message =
    request.target === DeployTarget.Kubernetes
      ? `the ${facts.backend ?? "in-memory"} store gives no KEDA wake query: generate without --keda and keep one replica, or use a store package that has one`
      : `--keda writes a ScaledObject, which is Kubernetes' own: ${request.target} has none`;
  return [{ code: "deploy.wake-query-missing", severity: DeploySeverity.Error, file: "", message }];
}

const triggerMetadataOf = (facts: DeployFacts, wake: KedaWakeQuery): YamlValue => ({
  query: wake.query,
  [SCALER_FIELDS[wake.scaler].target]: String(facts.maxConcurrentSteps ?? WORK_PER_INSTANCE),
  collection: wake.collection,
  dbName: wake.database,
});

/** What the file says of its query: which pool it speaks for, and what it does when it is out of date. */
const commentOf = ({ buildId }: DeployFacts): string =>
  (buildId === undefined
    ? [
        "The query names no build, for no attested build manifest says here which one the image is: it counts the queued work",
        "of every build. Work that this build refuses, or that is pinned to another one, then keeps this pool above zero.",
      ]
    : [
        `The query is of build ${buildId}: its own queued work and what is pinned to no build. Generate this`,
        "file again with every release, and apply it with the workloads: with an older build it does not see work pinned to",
        "the new one. A query that names no build counts the queued work of every build, and work that this build refuses, or",
        "that is pinned to another one, then keeps this pool above zero.",
      ]
  )
    .map((line) => `# ${line}\n`)
    .join("");

/** The trigger's authentication and the `ScaledObject` of one workload; `applicationObject`: the application's name as an object's. */
export function writeKeda(
  facts: DeployFacts,
  request: DeployRequest,
  workload: DeployWorkload,
  applicationObject: string,
): readonly GeneratedFile[] {
  const { wakeQuery: wake } = facts;
  if (wake === undefined || !isScaledByKeda(request, workload.role)) return [];
  const secret = secretNameOf(applicationObject);
  const authentication = {
    apiVersion: "keda.sh/v1alpha1",
    kind: "TriggerAuthentication",
    metadata: { name: secret },
    spec: {
      secretTargetRef: [
        { parameter: SCALER_FIELDS[wake.scaler].connection, name: secret, key: CONNECTION_KEY },
      ],
    },
  };
  const scaled = {
    apiVersion: "keda.sh/v1alpha1",
    kind: "ScaledObject",
    metadata: { name: workload.name },
    spec: {
      scaleTargetRef: { name: workload.name },
      minReplicaCount: request.minReplicas,
      maxReplicaCount: request.maxReplicas,
      cooldownPeriod: COOLDOWN_SECONDS,
      triggers: [
        {
          type: wake.scaler,
          metadata: triggerMetadataOf(facts, wake),
          authenticationRef: { name: secret },
        },
      ],
    },
  };
  return [
    { path: "database-trigger-authentication.yaml", content: yamlOf(authentication) },
    { path: `${workload.role}-scaled-object.yaml`, content: commentOf(facts) + yamlOf(scaled) },
  ];
}

/** What is left to do for the autoscaler. */
export function kedaWarningsOf(
  facts: DeployFacts,
  request: DeployRequest,
  applicationObject: string,
): readonly string[] {
  if (request.keda !== true) return [];
  const secret = `KEDA reads the database with the Secret ${secretNameOf(applicationObject)}, which is not generated: give it the key ${CONNECTION_KEY}, a connection string as the KEDA scaler takes it, of a user that may only read`;
  const noBuild =
    "the wake query names no build, so queued work that this build refuses, or that is pinned to another one, keeps the pool above zero: run generate and check where the image's attested build manifest is";
  const noCap = `the application caps no steps, so an instance is added for ${String(WORK_PER_INSTANCE)} pieces of work, a number nobody measured: set executionLimits.maxConcurrentSteps`;
  return [
    secret,
    ...(facts.buildId === undefined ? [noBuild] : []),
    ...(facts.maxConcurrentSteps === undefined ? [noCap] : []),
  ];
}
