import { ExecutionRole } from "../app/execution-role.js";
import type { KedaWakeQuery } from "./keda-queries.js";

/**
 * The deployment model (#1617): what a manifest says of one workload (`DeployUnit`), what the application says
 * that a manifest must agree with (`DeployFacts`) and the numbers of the platforms the rules compare them with.
 */

export enum DeployTarget {
  Kubernetes = "kubernetes",
  CloudRun = "cloud-run",
  Ecs = "ecs",
}

/** `ExecutionRole.All`, `Ingress`, `Api`, `Worker`, or the one-shot `agboss db migrate` of a rollout. */
export type DeployRole = ExecutionRole | "migrate";

/** What the application declares that a manifest must agree with. */
export interface DeployFacts {
  readonly applicationName: string;
  readonly applicationVersion: string;
  /** `executionLimits.shutdownTimeout`, in milliseconds. */
  readonly shutdownTimeoutMs: number;
  /** `serveAppHttp({ drainTimeout })`, in milliseconds: the HTTP part of a stop, before `app.close` begins. */
  readonly drainTimeoutMs: number;
  readonly maxConcurrentSteps: number | undefined;
  /** `deployment.scaleToZero`. */
  readonly scaleToZero: boolean;
  /** The database driver's backend (`"sqlite"`, `"postgres"`, …); absent when the application declares none. */
  readonly backend: string | undefined;
  /** The connections one instance's pool holds. */
  readonly poolSize: number;
  /** The file of a SQLite database, as far as it is known with no environment read. */
  readonly sqliteFile: SqliteFile | undefined;
  /** The attested build the application starts as; absent when no build manifest says it here. */
  readonly buildId?: string | undefined;
  /** What a KEDA scaler asks the database at zero instances (#786), for the pool of `buildId`; absent when the driver gives none. */
  readonly wakeQuery?: KedaWakeQuery | undefined;
  /** The same with no build named: it counts the queued work of every build. */
  readonly wholeWakeQuery?: KedaWakeQuery | undefined;
}

/** Where a SQLite database is: a path of the source, the variable that names one, or a temporary file of the process. */
export type SqliteFile =
  { readonly path: string } | { readonly variable: string } | { readonly isTemporary: true };

/** One probe, as the platform runs it. */
export interface DeployProbe {
  readonly path: string | undefined;
  readonly periodSeconds: number;
  readonly timeoutSeconds: number;
  readonly failureThreshold: number;
  /** Kubernetes: the grace of a restart this probe asks for, in place of the pod's. */
  readonly graceSeconds?: number | undefined;
  /** Why what it asks may not be the application: another host, a port the container does not say. */
  readonly elsewhere?: string | undefined;
}

/** One mount of a container. */
export interface DeployMount {
  readonly path: string;
  /** Whether what is written there outlives the pod; `undefined` when the manifest does not tell. */
  readonly keeps: boolean | undefined;
  /** What is mounted, for a message. */
  readonly what: string;
}

/** What a pod keeps, for a database that is a file of its own. */
export interface DeployStorage {
  /** Every mount of the container: the innermost one that covers a file is where the file is. */
  readonly mounts: readonly DeployMount[];
  /** The folder the process starts in, when the manifest says it. */
  readonly workingDir: string | undefined;
  /** The environment the manifest gives the container; `undefined` for a value it takes from elsewhere. */
  readonly environment: ReadonlyMap<string, string | undefined>;
  /** Whether an update starts the new pod while the old one still runs. */
  readonly overlapsOnUpdate: boolean;
}

/** One workload of a manifest, read back. */
export interface DeployUnit {
  readonly file: string;
  readonly target: DeployTarget;
  readonly name: string;
  /** The kind of its document: an autoscaler names it with the name. */
  readonly kind: string;
  readonly role: DeployRole;
  /** The namespace the manifests put it in: its own, or that of the kustomization that lists its file. */
  readonly namespace?: string | undefined;
  /** The repository of its image, with no tag. */
  readonly image?: string | undefined;
  /** Whether the manifest says that it is the application's (a label, a role in its command). */
  readonly isMarked?: boolean;
  /** `undefined` when the manifest does not say. */
  readonly minReplicas: number | undefined;
  readonly maxReplicas: number | undefined;
  /** The pods an update of a `Deployment` starts beside the running ones, in per cent of them or in number; absent = none that a manifest says. */
  readonly surge?: { readonly percent: number } | { readonly pods: number } | undefined;
  /** Why the replicas are the platform's to choose and not known; an autoscaler that names the workload settles them. */
  readonly replicasUnknown?: string | undefined;
  /** The time the platform gives a stopping instance: `terminationGracePeriodSeconds`, `stopTimeout`. */
  readonly graceSeconds: number | undefined;
  /** What runs before the application gets its signal. */
  readonly preStopSeconds: number;
  readonly liveness: DeployProbe | undefined;
  readonly readiness: DeployProbe | undefined;
  /** Kubernetes only: the probe the other two wait for. */
  readonly startup?: DeployProbe | undefined;
  /** Cloud Run only: CPU stays allocated outside a request. */
  readonly cpuAlwaysAllocated: boolean | undefined;
  readonly fargate: boolean;
  /** Kubernetes only: what the pod keeps; `undefined` on a platform with no disk that outlives an instance. */
  readonly storage: DeployStorage | undefined;
  /** The triggers of the KEDA `ScaledObject`s that scale it; absent when none does. */
  readonly triggers?: readonly ScaleTrigger[];
  /** An annotation of its `ScaledObject` keeps it at no instance, whatever the triggers say. */
  readonly isPausedAtZero?: boolean;
}

/** One trigger of a KEDA `ScaledObject`. */
export interface ScaleTrigger {
  readonly type: string;
  /** The work it adds an instance for, when its scaler has such a threshold and the manifest names it. */
  readonly threshold: number | undefined;
  /** Whether the threshold is one to compare: the scaler counts work, and what the manifest says of it could be read. */
  readonly isCompared: boolean;
  /** What a scaler that asks a database asks it, as the manifest says it; absent for the other scalers. */
  readonly asks?: TriggerQuestion | undefined;
}

/** The question of a database trigger: compared with the driver's own wake query, word for word. */
export interface TriggerQuestion {
  readonly query: string | undefined;
  readonly collection: string | undefined;
  readonly database: string | undefined;
  /** The amount of work under which KEDA leaves the pool at zero; absent = 0. */
  readonly activation: string | undefined;
}

export enum DeploySeverity {
  Error = "error",
  /** Something a rule needs is not established: nothing is known to be wrong, and the verdict is no pass. */
  Unverified = "unverified",
  Warning = "warning",
}

export interface DeployProblem {
  readonly code: string;
  readonly severity: DeploySeverity;
  readonly file: string;
  readonly message: string;
}

/** The port the adapter listens on (`serveAppHttp` default). */
export const DEPLOY_PORT = 8080;
/** The paths the adapter answers its probes on. */
export const LIVENESS_PATHS: readonly string[] = ["/livez", "/health/live"];
export const READINESS_PATHS: readonly string[] = ["/readyz", "/health/ready"];
/** A lease whose holder died is taken over after this many seconds: a liveness window must not be shorter. */
export const LEASE_TAKEOVER_SECONDS = 60;
/** Slack above the drain and `shutdownTimeout`, for the exit. */
export const GRACE_MARGIN_SECONDS = 10;
/** The `preStop` sleep of a Kubernetes pod: the time its endpoint takes to leave the load balancer. */
export const KUBERNETES_PRE_STOP_SECONDS = 5;
/** Cloud Run sends SIGTERM and kills after this many seconds, fixed. */
export const CLOUD_RUN_GRACE_SECONDS = 10;
/** The longest drain and `shutdownTimeout` together that fit the Cloud Run grace, 2 s left for the exit. */
export const CLOUD_RUN_MAX_STOP_SECONDS = CLOUD_RUN_GRACE_SECONDS - 2;
/** Fargate caps `stopTimeout`. */
export const FARGATE_MAX_STOP_SECONDS = 120;

type StopTimes = Pick<DeployFacts, "drainTimeoutMs" | "shutdownTimeoutMs">;

/** What an instance takes from its signal to its exit, in milliseconds: the HTTP drain, then `app.close`, one after the other. */
export const stopMsOf = (facts: StopTimes): number =>
  facts.drainTimeoutMs + facts.shutdownTimeoutMs;

/** The grace a platform must give: what runs before the signal, the drain, the shutdown timeout and the margin. */
export const graceSecondsOf = (preStopSeconds: number, facts: StopTimes): number =>
  preStopSeconds + Math.ceil(stopMsOf(facts) / 1000) + GRACE_MARGIN_SECONDS;
