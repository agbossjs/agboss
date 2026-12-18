import type { CliCode } from "./cli-codes.js";
import { OTHER_CODES } from "./cli-codes-other.js";
import type { CliErrorKind } from "./errors.js";

/** The failures of `agboss observability generate | check` (#1612), by the exit code each gives. */
const of = (
  kind: CliErrorKind,
  rows: readonly (readonly [string, string, string])[],
): readonly CliCode[] => rows.map(([code, means, fix]) => ({ code, kind, means, fix }));

export const OBSERVABILITY_CODES: readonly CliCode[] = [
  ...of("language", [
    [
      "observability.artifact-missing",
      "a generated operational artifact (otel-collector.yaml, prometheus-rules.yaml, grafana-dashboard.json) is not in the folder",
      "agboss observability generate --out-dir <dir>",
    ],
    [
      "observability.invalid-cluster-aggregation",
      "a Prometheus rule or a Grafana panel sums an agboss_cluster_* gauge: every replica reports the same value, so the sum is multiplied by the replica count",
      "aggregate it with max; agboss observability generate --out-dir <dir> --force rewrites the file",
    ],
    [
      "observability.artifact-drift",
      "a committed operational artifact differs from what the application and the metric catalog generate now",
      "agboss observability generate --out-dir <dir> --force",
    ],
  ]),
  ...of("conflict", [
    [
      "observability.output-exists",
      "a generated operational artifact already exists in the folder and differs",
      "--force overwrites it",
    ],
  ]),
];

/** The failures of the other commands, and these (`cli-codes.ts` lists them as one: its file limit). */
export const OTHER_AND_OBSERVABILITY_CODES: readonly CliCode[] = [
  ...OTHER_CODES,
  ...OBSERVABILITY_CODES,
];
