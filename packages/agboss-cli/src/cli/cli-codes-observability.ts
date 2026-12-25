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

/** The failures of `agboss reflect score` and of the certificates its judges need (#1664): nothing is spent under any. */
const SCORING_CODES: readonly CliCode[] = [
  ...of("language", [
    [
      "build.judge-certificate",
      "a live judge's certificate is not the one of the judge as this build runs it: its prompt, model or provider changed, it is too old, or its file is missing or damaged",
      "agboss eval certify --suite <name> --out <dir>",
    ],
    [
      "eval.judge-name-no-file",
      "a judge's name cannot name its certificate file: it is not kebab-case, or too long",
      "give the judge a short kebab-case name",
    ],
  ]),
  ...of("eval-blocked", [
    [
      "eval.nothing-to-certify",
      "the suite has no judge that a certificate covers",
      "declare the judge as @Judge({ model, prompt }), with no judge() of its own",
    ],
    [
      "reflection.judge-refused",
      "no judge may score the runs: none is declared, or its certificate is missing or is not the judge's as it runs",
      "declare the judge in Reflection.periodic({ judges }) with the certificate of its calibration",
    ],
  ]),
  ...of("conflict", [
    [
      "reflection.score-key-in-use",
      "the --idempotency-key belongs to a scoring that still runs, or to another request",
      "ask again once it has ended, or use a new key for a new request",
    ],
  ]),
];

/** The failures of the other commands, and these (`cli-codes.ts` lists them as one: its file limit). */
export const OTHER_AND_OBSERVABILITY_CODES: readonly CliCode[] = [
  ...OTHER_CODES,
  ...OBSERVABILITY_CODES,
  ...SCORING_CODES,
];
