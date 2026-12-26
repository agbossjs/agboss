/** `agboss deploy generate | check` (#1617): the deployment manifests of an application, written and proved offline. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, DRAIN_TIMEOUT, flag, PROFILE_OPTIONS, text, WORKLOAD } from "./options.js";

const MAX_DB = text(
  "max-db-connections",
  "<n>",
  "the database's max_connections: the pools of every replica at its most, and the migration's or those an update adds, must stay under it",
);

export const DEPLOY_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "Writes and checks, offline, the deployment manifests of an application for Kubernetes, Cloud Run or ECS (Fargate): the time an instance is given to stop (the pre-stop wait, the HTTP drain, shutdownTimeout and a margin to exit), the probes the @agboss/core/http adapter answers, one workload for every duty or an ingress and a worker, and the migration that runs before a rollout (agboss db migrate --online-only). The same rules prove a manifest written by hand. The application is assembled with no instance, no store and no key.",
  summary:
    "generate (generate), write a Helm v2 chart (helm), and check offline (check) Kubernetes, Cloud Run or ECS manifests against the application's shutdown, probes, replicas and connection budget",
  usage: "agboss deploy <generate|helm|check> [options]",
  positionals: "generate | helm | check",
  options: [],
  subcommands: {
    generate: {
      category: "Runtime & Operations",
      summary: "write the manifests of the application for --target, the same bytes on every run",
      usage:
        "agboss deploy generate --target <kubernetes|cloud-run|ecs> [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>] [--json]",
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
        flag(
          "with-api",
          "with --topology split: also an api workload, for callers that wait for the answer (execute, resume)",
        ),
        text("min-replicas", "<n>", "replicas at rest (default 1)"),
        text("max-replicas", "<n>", "replicas at the most (default 4; 1 for SQLite)"),
        MAX_DB,
        text("image", "<ref>", "the container image (default <application>:<version>)"),
        DRAIN_TIMEOUT,
        text(
          "output",
          "<dir>",
          "where to write the files (created when missing); without it they are printed",
        ),
        flag(
          "keda",
          "Kubernetes: also write a KEDA ScaledObject that wakes the workers with the wake query of the application's database",
        ),
        flag("force", "overwrite files that exist and differ"),
        APPLICATION,
        ...PROFILE_OPTIONS,
      ],
      description:
        "Assembles the application (no key needed) and writes one manifest per workload and, for a database that is not SQLite, the migration Job or task; the Kubernetes Job has a name of its release (the version and a digest of it and the image) and is deleted a day after it ran. terminationGracePeriodSeconds / stopTimeout is the pre-stop wait (5 s on Kubernetes) + the drainTimeout of serveAppHttp (10 s unless --drain-timeout says another) + shutdownTimeout + 10 s. Liveness is 10 s x 9 misses (90 s, past the 60 s a lease takes to be taken over), readiness /readyz every 5 s. For SQLite on Kubernetes it also writes a PersistentVolumeClaim, mounts it where the file is and replaces the one pod instead of overlapping two; on Cloud Run and ECS, which keep no file, SQLite is refused. On Cloud Run, which stops an instance 10 s after SIGTERM, a drain and shutdownTimeout over 8 s together are a warning, and agboss deploy check fails until they are lowered. Beside the manifests it writes ROLLOUT.md: the commands that run the migration to its end before the workloads are applied, and what to do when it fails. A manifest that would break a rule (SQLite on a relative path, SQLite on more than one pod, a worker at zero without deployment.scaleToZero or without --keda, more connections than --max-db-connections, Fargate over 120 s) is not written (exit 3), nor one for an application name no platform takes. Not generated: the containers' environment (the database's settings and the keys). With --keda, on Kubernetes, it also writes the ScaledObject of the workload that runs the background duties, whose trigger asks the application's own database whether work needs a worker (the wake query of its driver, #786), and the TriggerAuthentication that takes the connection string from a Secret you make; its Deployment then names no replicas, and with deployment.scaleToZero --min-replicas 0 lets the pool rest at zero. A driver that gives no wake query is refused ([deploy.wake-query-missing]). A file that exists and differs is not overwritten without --force (exit 4, deploy.output-exists).",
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
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict, EXIT.unverified],
      seeAlso: ["agboss deploy check <path>", "agboss db migrate --online-only"],
    },
    helm: {
      category: "Runtime & Operations",
      summary: "write a Helm v2 chart for the application, the same bytes on every run",
      usage:
        "agboss deploy helm [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>] [--json]",
      options: [
        text(
          "topology",
          "<topology>",
          "unified: one workload that runs every duty (default); split: an ingress that takes work in and a worker that runs it",
          { choices: ["unified", "split"], default: "unified" },
        ),
        flag(
          "with-api",
          "with --topology split: also an api workload, for callers that wait for the answer (execute, resume)",
        ),
        text("min-replicas", "<n>", "replicas at rest (default 1)"),
        text("max-replicas", "<n>", "replicas at the most (default 4; 1 for SQLite)"),
        MAX_DB,
        text("image", "<ref>", "the container image (default <application>:<version>)"),
        DRAIN_TIMEOUT,
        text(
          "output",
          "<dir>",
          "where to write the chart directory (created when missing); without it the files are printed",
        ),
        flag(
          "keda",
          "also write a KEDA ScaledObject that wakes the workers with the wake query of the application's database",
        ),
        flag("force", "overwrite files that exist and differ"),
        APPLICATION,
        ...PROFILE_OPTIONS,
      ],
      description:
        "Assembles the application (no key needed), validates the Kubernetes manifests against the same rules agboss deploy generate applies to its Kubernetes target (and --max-db-connections when given), and writes a deterministic Helm v2 chart (Chart.yaml, values.yaml, templates/_helpers.tpl, templates/*.yaml, and ROLLOUT.md for non-SQLite stores). The migration Job carries pre-install,pre-upgrade Helm hook annotations so Helm runs it before deploying the workloads. Existing differing files are not overwritten without --force (exit 4, deploy.output-exists). To verify rendered templates with custom values, run helm template and pass the output to agboss deploy check.",
      examples: [
        { command: "agboss deploy helm --topology split --output deploy/chart" },
        { command: "agboss deploy helm --keda --output deploy/chart --json" },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict, EXIT.unverified],
      seeAlso: ["agboss deploy generate --target kubernetes", "agboss deploy check <path>"],
    },
    check: {
      category: "Language & Verification",
      summary:
        "check the manifests offline: stop time, probes, SQLite and its volume, Cloud Run billing, scale to zero, connection budget",
      usage:
        "agboss deploy check <path> [--workload <list>] [--max-db-connections <n>] [--drain-timeout <seconds>] [--profile <list>] [--application <path>] [--json]",
      positionals: "<path>",
      options: [WORKLOAD, MAX_DB, DRAIN_TIMEOUT, APPLICATION, ...PROFILE_OPTIONS],
      description:
        "Reads the manifests of <path> (a file, or the .yaml, .yml and .json of a folder, its subfolders not: Kubernetes Deployment, StatefulSet, ScaledObject, HorizontalPodAutoscaler, Job and List, Cloud Run Service, WorkerPool and Job, ECS task definitions) and proves them against the application. Exit 3 with [deploy.grace-period-too-short], [deploy.fargate-grace-above-platform-cap], [deploy.cloud-run-grace-exceeded], [deploy.liveness-shorter-than-takeover], [deploy.probe-path-mismatch], [deploy.probe-missing], [deploy.sqlite-shared-across-pods], [deploy.sqlite-without-volume], [deploy.sqlite-path-relative], [deploy.sqlite-rolling-update], [deploy.request-billing-on-worker], [deploy.scale-to-zero-without-app-flag], [deploy.scale-to-zero-missing-store-trigger] and, with --max-db-connections, [deploy.connection-budget-exceeded]; [deploy.manifest-unreadable] for what is not YAML 1.2 or JSON, [deploy.field-unreadable] for a value no rule can be proved with, and [deploy.no-workload]. The workloads held to the rules are the application's: those with an agboss.dev/ label, annotation or tag, one of our execution roles as an argument of the process or agboss db migrate in the command, a name in --workload, or the image of one of these; with none of it, the only workload there is, or several of one image. A Deployment, StatefulSet, Cloud Run service or ECS definition beside them is not verified ([deploy.workload-left-out], exit 10) until it is labelled agboss.dev/role: none (the line to add is printed) or --workload lists the application's; those, and a CronJob, are left out in one line, a warning. Exit 0 is only for what it understood. When no rule is broken but the manifests leave open something a rule needs, the verdict is unverified, exit 10: [deploy.role-not-verified] (the role is that of the process the command runs, not of a label), [deploy.replicas-not-verified] (when SQLite or --max-db-connections counts them), [deploy.scale-target-not-verified] and [deploy.workload-repeated] (one name in namespaces that are not told apart), [deploy.workload-not-recognised] (nothing says which workload is the application's, or --workload names one that is not there), [deploy.grace-not-verified], [deploy.pre-stop-not-timed], [deploy.sqlite-path-unknown], [deploy.probe-not-checked], [deploy.wake-query-not-verified] (no KEDA trigger asks the wake query of the application's driver), [deploy.overrides-not-applied] (a kustomization that changes something, a HelmRelease: render it first) and [deploy.workload-not-checked] (a folder, containers of another kind that may be an instance, an unknown kind that names a workload). In --json result.verdict is agrees, unverified or broken, and result.connectionBudget is checked, not-checked (no --max-db-connections) or not-needed. [deploy.keda-threshold-mismatch] is a warning. Without --drain-timeout it says which drain it counted with. agboss check can run this check beside the language's.",
      examples: [
        { command: "agboss deploy check deploy/k8s --max-db-connections 100" },
        { command: "agboss deploy check deploy/run/worker-service.yaml --json" },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.unverified],
      seeAlso: ["agboss deploy generate --target <platform>", "agboss check --deployment <path>"],
    },
  },
};
