import { ExecutionRole } from "../app/execution-role.js";
import type { DeployFacts, DeployProblem, DeployRole, DeployTarget } from "./deploy-model.js";

/** What `agboss deploy generate` is asked for (#1617). */
export interface DeployRequest {
  readonly target: DeployTarget;
  /** `unified`: one workload of every duty; `split`: `ingress` and `worker`. */
  readonly topology: "unified" | "split";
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
export const MIN_REPLICAS_LABEL = "agboss.dev/min-replicas";
export const MAX_REPLICAS_LABEL = "agboss.dev/max-replicas";

export const rolesOf = (request: DeployRequest): readonly ExecutionRole[] =>
  request.topology === "split"
    ? [ExecutionRole.Ingress, ExecutionRole.Worker]
    : [ExecutionRole.All];

/** `--role <role>` for a split workload; the default role (`all`) takes none. */
export const argsOf = (role: DeployRole): readonly string[] =>
  role === ExecutionRole.All || role === "migrate" ? [] : ["--role", role];
