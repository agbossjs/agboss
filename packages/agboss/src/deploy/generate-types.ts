import { ExecutionRole } from "../app/execution-role.js";
import type { DeployFacts, DeployProblem, DeployRole, DeployTarget } from "./deploy-model.js";

/** What `agboss deploy generate` is asked for (#1617). */
export interface DeployRequest {
  readonly target: DeployTarget;
  /** `unified`: one workload of every duty; `split`: `ingress` and `worker`, and `api` when it is asked for. */
  readonly topology: "unified" | "split";
  /** `split` only: also a workload of `ExecutionRole.Api`, whose callers wait for an answer (`execute`, `resume`). */
  readonly withApi?: boolean | undefined;
  readonly minReplicas: number;
  readonly maxReplicas: number;
  readonly image: string;
  /** Kubernetes only: also write the KEDA autoscaler of the workload that runs the background duties (#786). */
  readonly keda?: boolean | undefined;
}

/** One workload to write: the role it runs and its replicas. */
export interface DeployWorkload {
  readonly role: DeployRole;
  readonly name: string;
  readonly args: readonly string[];
  readonly minReplicas: number;
}

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

export interface GeneratedDeployment {
  readonly files: readonly GeneratedFile[];
  readonly warnings: readonly string[];
  /** Why nothing is written: an application whose name the platform does not take, or a database it cannot put on a volume. */
  readonly problems: readonly DeployProblem[];
}

/** A platform's writer: the files of one workload. */
export type WorkloadWriter = (
  facts: DeployFacts,
  request: DeployRequest,
  workload: DeployWorkload,
) => GeneratedFile;

/** The command a rollout's one-shot runs before the new build takes traffic. */
export const MIGRATE_COMMAND: readonly string[] = ["agboss", "db", "migrate", "--online-only"];

/** How the files are released, for the person who does it; no manifest. */
export const ROLLOUT_FILE = "ROLLOUT.md";

export const ROLE_LABEL = "agboss.dev/role";
/** The role on Cloud Run, whose label keys are Google's: lower case letters, digits, `_` and `-` alone. */
export const CLOUD_RUN_ROLE_LABEL = "agboss-role";
/** The role label of what is no instance of the application: `deploy check` leaves it out. */
export const LEFT_OUT = "none";
export const MIN_REPLICAS_LABEL = "agboss.dev/min-replicas";
export const MAX_REPLICAS_LABEL = "agboss.dev/max-replicas";

export function rolesOf(request: DeployRequest): readonly ExecutionRole[] {
  if (request.topology !== "split") return [ExecutionRole.All];
  const api = request.withApi === true ? [ExecutionRole.Api] : [];
  return [ExecutionRole.Ingress, ...api, ExecutionRole.Worker];
}

/** `--role <role>` for a split workload; the default role (`all`) takes none. */
export const argsOf = (role: DeployRole): readonly string[] =>
  role === ExecutionRole.All || role === "migrate" ? [] : ["--role", role];
