import { parse } from "yaml";
import { ARTIFACT_FILES, artifactsOf, type ArtifactFile } from "./artifacts.js";
import type { ObservabilityArtifactInputs } from "./inputs.js";

/** The failures of `agboss observability check`, by the code each is reported under. */
export type ObservabilityProblemCode =
  | "observability.artifact-missing"
  | "observability.invalid-cluster-aggregation"
  | "observability.artifact-drift";

export interface ObservabilityProblem {
  readonly code: ObservabilityProblemCode;
  readonly file: ArtifactFile;
  readonly message: string;
}

/** What a parenthesis opened: `true` a `sum` (the replicas' values added), `false` a `max` / `min` / `avg` / `group` (back to one value), none anything else. */
type Frame = boolean | undefined;

/** The aggregation a `(` belongs to, read from the text before it: its name, then an optional `by (…)` / `without (…)`. */
const AGGREGATION = /\b(sum|max|min|avg|group)(?:\s+(?:by|without)\s*\([^()]*\))?\s*$/;

function frameBefore(text: string): Frame {
  const name = AGGREGATION.exec(text)?.[1];
  return name === undefined ? undefined : name === "sum";
}

/**
 * Whether `expr` reads an `agboss_cluster_*` series right inside a `sum`: the nearest aggregation around it is a `sum`
 * (a `max` / `min` / `avg` / `group` between them takes the replicas back to one value). A parenthesis left open is
 * read to the end of the text: a broken expression is refused, never let through.
 */
export function sumsClusterGauge(expr: string): boolean {
  const open = Array.of<Frame>();
  for (const [at, char] of expr.split("").entries()) {
    if (char === "(") open.push(frameBefore(expr.slice(0, at)));
    else if (char === ")") open.pop();
    else if (
      expr.startsWith("agboss_cluster_", at) &&
      [...open].reverse().find((frame) => frame !== undefined) === true
    )
      return true;
  }
  return false;
}

/** A file's data: JSON for the dashboard, YAML for the rest. */
function parsedOf(file: ArtifactFile, text: string): unknown {
  return file === "grafana-dashboard.json" ? (JSON.parse(text) as unknown) : parse(text);
}

/** Every PromQL expression of a rules file or a dashboard: the `expr` of a rule, of a panel's target. */
function expressionsOf(file: ArtifactFile, text: string): readonly string[] {
  const found = Array.of<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "object" && value !== null)
      for (const [key, inner] of Object.entries(value)) {
        if (key === "expr" && typeof inner === "string") found.push(inner);
        else walk(inner);
      }
  };
  walk(parsedOf(file, text));
  return found;
}

/** The keys whose string is the name of a rule or a panel. */
const NAMING_KEYS: ReadonlySet<string> = new Set(["alert", "record", "title"]);

/** The names a document lists, for telling what drifted (a rule, a metric, a panel). */
function namesOf(file: ArtifactFile, text: string): readonly string[] {
  const names = Array.of<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "object" && value !== null)
      for (const [key, inner] of Object.entries(value)) nameOf(key, inner, names, walk);
  };
  walk(parsedOf(file, text));
  return names;
}

/** What one entry of a document adds to `names`; any other entry is walked into. */
function nameOf(
  key: string,
  inner: unknown,
  names: string[],
  walk: (value: unknown) => void,
): void {
  if (NAMING_KEYS.has(key) && typeof inner === "string") names.push(inner);
  else if (key === "metric_names" && Array.isArray(inner)) names.push(...inner.map(String));
  else walk(inner);
}

/** The canonical form of a file's data: what two texts are compared by, never their bytes or key order. */
function canonicalOf(file: ArtifactFile, text: string): string {
  const sorted = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, inner]) => [key, sorted(inner)]),
    );
  };
  return JSON.stringify(sorted(parsedOf(file, text)));
}

/** What differs in the names of two versions of a file, as one sentence. */
function driftText(file: ArtifactFile, found: string, expected: string): string {
  const have = new Set(namesOf(file, found));
  const want = new Set(namesOf(file, expected));
  const missing = [...want].filter((name) => !have.has(name));
  const extra = [...have].filter((name) => !want.has(name));
  const parts = [
    ...(missing.length === 0 ? [] : [`missing: ${missing.join(", ")}`]),
    ...(extra.length === 0 ? [] : [`not in the application any more: ${extra.join(", ")}`]),
  ];
  return parts.length === 0
    ? `${file} differs from what the application and the metric catalog generate (a value was edited)`
    : `${file} is out of date (${parts.join("; ")})`;
}

/**
 * The offline check of committed artifacts (#1612): each file present, no `agboss_cluster_*` gauge summed, and
 * each file the same data as what the application and the catalog generate now. `read` gives a file's text, or
 * `undefined` when there is none.
 */
export function verifyArtifacts(
  input: ObservabilityArtifactInputs,
  read: (file: ArtifactFile) => string | undefined,
): readonly ObservabilityProblem[] {
  const fresh = artifactsOf(input);
  const problems: ObservabilityProblem[] = [];
  for (const file of ARTIFACT_FILES) {
    const text = read(file);
    if (text === undefined) {
      problems.push({
        code: "observability.artifact-missing",
        file,
        message: `${file} is missing`,
      });
      continue;
    }
    try {
      if (file !== "otel-collector.yaml")
        for (const expr of expressionsOf(file, text))
          if (sumsClusterGauge(expr))
            problems.push({
              code: "observability.invalid-cluster-aggregation",
              file,
              message: `${file}: "${expr}" sums an agboss_cluster_* gauge: every replica reports the same value, so the sum is multiplied by the replica count — use max`,
            });
      if (canonicalOf(file, text) !== canonicalOf(file, fresh[file]))
        problems.push({
          code: "observability.artifact-drift",
          file,
          message: driftText(file, text, fresh[file]),
        });
    } catch {
      problems.push({
        code: "observability.artifact-drift",
        file,
        message: `${file} is not valid ${file.endsWith(".json") ? "JSON" : "YAML"}`,
      });
    }
  }
  return problems;
}
