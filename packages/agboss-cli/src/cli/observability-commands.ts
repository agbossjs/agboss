/** `agboss observability generate | check` (#1612, #1612-E): the operational artifacts of an application's metrics. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text } from "./options.js";

const DATASOURCE = text(
  "prometheus-datasource",
  "<uid>",
  "the Grafana datasource uid of the dashboard (default ${DS_PROMETHEUS}, an input of Grafana's import)",
);

export const OBSERVABILITY_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "Generates and checks, offline, the operational artifacts of an application's OpenTelemetry metrics: an OpenTelemetry Collector configuration, Prometheus recording and alerting rules and a Grafana dashboard, made from what the application declares (workflows, providers, models, knowledge bases, channels) and the metric catalog of @agboss/core. Every agboss.cluster.* gauge is aggregated with max (every replica reports the same value) and every agboss.instance.* metric with sum. Nothing is read from a store and no key is needed.",
  summary:
    "generate (generate) and check offline (check) the OpenTelemetry Collector config, Prometheus rules and Grafana dashboard of the application's metrics",
  usage: "agboss observability <generate|check> [options]",
  positionals: "generate | check",
  options: [],
  subcommands: {
    generate: {
      category: "Runtime & Operations",
      summary:
        "write otel-collector.yaml, prometheus-rules.yaml and grafana-dashboard.json for the application, the same bytes on every run",
      usage:
        "agboss observability generate --out-dir <dir> [--force] [--prometheus-datasource <uid>] [--profile <list>] [--application <path>] [--json]",
      options: [
        text("out-dir", "<dir>", "where to write the three files (created when missing)", {
          required: true,
        }),
        flag("force", "overwrite files that exist and differ"),
        DATASOURCE,
        APPLICATION,
        ...PROFILE_OPTIONS,
      ],
      description:
        "Assembles the application (no key needed) and writes otel-collector.yaml, prometheus-rules.yaml and grafana-dashboard.json to --out-dir, deterministically: no timestamps, so a rerun on an unchanged application changes nothing. A file that exists and differs is not overwritten without --force (exit 4, observability.output-exists).",
      examples: [
        { command: "agboss observability generate --out-dir ops/observability --json" },
        { command: "agboss observability generate --out-dir ops/observability --force" },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
      seeAlso: ["agboss observability check --dir <dir>", "agboss describe"],
    },
    check: {
      category: "Language & Verification",
      summary:
        "check the committed artifacts offline: none missing, no agboss_cluster_* gauge summed, none out of date",
      usage:
        "agboss observability check --dir <dir> [--prometheus-datasource <uid>] [--profile <list>] [--application <path>] [--json]",
      options: [
        text("dir", "<dir>", "the folder of the three committed files", { required: true }),
        DATASOURCE,
        APPLICATION,
        ...PROFILE_OPTIONS,
      ],
      description:
        "Reads the three files of --dir and compares them with what the application and the metric catalog generate now (their data, not their bytes or key order). Exit 3 with [observability.artifact-missing], [observability.invalid-cluster-aggregation] (a rule or a panel that sums an agboss_cluster_* gauge) or [observability.artifact-drift] (naming what drifted and the generate command that fixes it). Reads no store and no key.",
      examples: [
        { command: "agboss observability check --dir ops/observability" },
        { command: "agboss observability check --dir ops/observability --json" },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
      seeAlso: ["agboss observability generate --out-dir <dir>"],
    },
  },
};
