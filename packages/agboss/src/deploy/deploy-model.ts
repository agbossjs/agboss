import { ExecutionRole } from "../app/execution-role.js";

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
  readonly maxConcurrentSteps: number | undefined;
  /** `deployment.scaleToZero`. */
  readonly scaleToZero: boolean;
  /** The database driver's backend (`"sqlite"`, `"postgres"`, …); absent when the application declares none. */
  readonly backend: string | undefined;
  /** The connections one instance's pool holds. */
  readonly poolSize: number;
}

/** One probe, as the platform runs it. */
export interface DeployProbe {
  readonly path: string | undefined;
  readonly periodSeconds: number;
  readonly timeoutSeconds: number;
  readonly failureThreshold: number;
}

/** One workload of a manifest, read back. */
export interface DeployUnit {
  readonly file: string;
  readonly target: DeployTarget;
  readonly name: string;
  readonly role: DeployRole;
  /** `undefined` when the manifest does not say. */
  readonly minReplicas: number | undefined;
  readonly maxReplicas: number | undefined;
  /** The time the platform gives a stopping instance: `terminationGracePeriodSeconds`, `stopTimeout`. */
  readonly graceSeconds: number | undefined;
  /** What runs before the application gets its signal. */
  readonly preStopSeconds: number;
  readonly liveness: DeployProbe | undefined;
  readonly readiness: DeployProbe | undefined;
  /** Cloud Run only: CPU stays allocated outside a request. */
  readonly cpuAlwaysAllocated: boolean | undefined;
  readonly fargate: boolean;
}

export enum DeploySeverity {
  Error = "error",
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
/** Slack above `shutdownTimeout` for the drain and the exit. */
export const GRACE_MARGIN_SECONDS = 10;
/** The `preStop` sleep of a Kubernetes pod: the time its endpoint takes to leave the load balancer. */
export const KUBERNETES_PRE_STOP_SECONDS = 5;
/** Cloud Run sends SIGTERM and kills after this many seconds, fixed. */
export const CLOUD_RUN_GRACE_SECONDS = 10;
/** The longest `shutdownTimeout` that fits the Cloud Run grace with the drain's own margin. */
export const CLOUD_RUN_MAX_SHUTDOWN_SECONDS = 8;
/** Fargate caps `stopTimeout`. */
export const FARGATE_MAX_STOP_SECONDS = 120;

/** The grace a platform must give: what runs before the signal, the shutdown timeout and the margin. */
export const graceSecondsOf = (preStopSeconds: number, shutdownTimeoutMs: number): number =>
  preStopSeconds + Math.ceil(shutdownTimeoutMs / 1000) + GRACE_MARGIN_SECONDS;
