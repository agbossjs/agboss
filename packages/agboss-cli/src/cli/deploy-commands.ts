/** `agboss deploy generate | check` (#1617): the deployment manifests of an application, written and proved offline. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text } from "./options.js";

const MAX_DB = text(
  "max-db-connections",
  "<n>",
  "the database's max_connections: the pools of every replica at its most, and the migration's, must stay under it",
);

export const DEPLOY_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "Writes and checks, offline, the deployment manifests of an application for Kubernetes, Cloud Run or ECS (Fargate): the time an instance is given to stop (the pre-stop wait, shutdownTimeout and a margin to drain), the probes the @agboss/core/http adapter answers, one workload for every duty or an ingress and a worker, and the migration that runs before a rollout (agboss db migrate --online-only). The same rules prove a manifest written by hand. The application is assembled with no instance, no store and no key.",
  summary:
    "generate (generate) and check offline (check) Kubernetes, Cloud Run or ECS manifests against the application's shutdown, probes, replicas and connection budget",
  usage: "agboss deploy <generate|check> [options]",
  positionals: "generate | check",
  options: [],
  subcommands: {
    generate: {
      category: "Runtime & Operations",
      summary: "write the manifests of the application for --target, the same bytes on every run",
      usage:
        "agboss deploy generate --target <kubernetes|cloud-run|ecs> [--topology <unified|split>] [--min-replicas <n>] [--max-replicas <n>] [--image <ref>] [--output <dir>] [--force] [--profile <list>] [--application <path>] [--json]",
      options: [
        text("target", "<platform>", "kubernetes, cloud-run or ecs", {
          required: true,
          choices: ["kubernetes", "cloud-run", "ecs"],
        }),
        text(
          "topology",
          "<topology>",
          "unified: one workload that runs every duty (default); split: an ingress that takes work in and a worker that runs it",
          { choices: ["unified", "split"], default: "unified" },
        ),
        text("min-replicas", "<n>", "replicas at rest (default 1)"),
        text("max-replicas", "<n>", "replicas at the most (default 4; 1 for SQLite)"),
        text("image", "<ref>", "the container image (default <application>:<version>)"),
        text(
          "output",
          "<dir>",
          "where to write the files (created when missing); without it they are printed",
        ),
        flag("force", "overwrite files that exist and differ"),
        APPLICATION,
        ...PROFILE_OPTIONS,
      ],
      description:
        "Assembles the application (no key needed) and writes one manifest per workload and, for a database that is not SQLite, the migration Job or task. terminationGracePeriodSeconds / stopTimeout is the pre-stop wait (5 s on Kubernetes) + shutdownTimeout + 10 s. Liveness is 10 s x 9 misses (90 s, past the 60 s a lease takes to be taken over), readiness /readyz every 5 s. On Cloud Run, which stops an instance 10 s after SIGTERM, a shutdownTimeout over 8 s is written as 8 s with a warning, and agboss deploy check fails until the application's own is lowered. A manifest that would break a rule (SQLite on more than one pod, a worker at zero without deployment.scaleToZero, Fargate over 120 s) is not written (exit 3). Not generated: KEDA (follow-up of #786). A file that exists and differs is not overwritten without --force (exit 4, deploy.output-exists).",
      examples: [
        {
          command:
            "agboss deploy generate --target kubernetes --topology split --output deploy/k8s",
        },
        { command: "agboss deploy generate --target cloud-run --output deploy/run --json" },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
      seeAlso: ["agboss deploy check <path>", "agboss db migrate --online-only"],
    },
    check: {
      category: "Language & Verification",
      summary:
        "check the manifests offline: stop time, probes, SQLite, Cloud Run billing, scale to zero, connection budget",
      usage:
        "agboss deploy check <path> [--max-db-connections <n>] [--profile <list>] [--application <path>] [--json]",
      positionals: "<path>",
      options: [MAX_DB, APPLICATION, ...PROFILE_OPTIONS],
      description:
        "Reads the manifests of <path> (a file or a folder of .yaml, .yml and .json: Kubernetes Deployment, ScaledObject and Job, Cloud Run Service, WorkerPool and Job, ECS task definitions) and proves them against the application. Exit 3 with [deploy.grace-period-too-short], [deploy.fargate-grace-above-platform-cap], [deploy.cloud-run-grace-exceeded], [deploy.liveness-shorter-than-takeover], [deploy.probe-path-mismatch], [deploy.sqlite-shared-across-pods], [deploy.request-billing-on-worker], [deploy.scale-to-zero-without-app-flag] and, with --max-db-connections, [deploy.connection-budget-exceeded]; [deploy.manifest-unreadable] for YAML outside the subset read (no block scalars, anchors or tags) and [deploy.no-workload]. Not checked yet: the KEDA triggers (follow-up of #786). agboss check --deployment <path> is this check, beside the language's.",
      examples: [
        { command: "agboss deploy check deploy/k8s --max-db-connections 100" },
        { command: "agboss deploy check deploy/run/worker-service.yaml --json" },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
      seeAlso: ["agboss deploy generate --target <platform>", "agboss check --deployment <path>"],
    },
  },
};
