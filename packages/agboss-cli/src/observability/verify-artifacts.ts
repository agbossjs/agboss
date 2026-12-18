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

/** The aggregations that make a cluster gauge's one value many: it is the same on every replica. */
const MULTIPLYING = /\bsum(?:\s+(?:by|without)\s*\([^()]*\))?\s*\(/g;
/** What takes a cluster gauge's replicas back to one value inside a `sum`. */
const COLLAPSING = /\b(?:max|min|avg|group)(?:\s+(?:by|without)\s*\([^()]*\))?\s*\(/g;

/** The text of the parentheses opened right before `from`, to their match; none when unbalanced. */
function balancedFrom(expr: string, from: number): string | undefined {
  let depth = 1;
  for (let at = from; at < expr.length; at += 1) {
    if (expr[at] === "(") depth += 1;
    else if (expr[at] === ")") {
      depth -= 1;
      if (depth === 0) return expr.slice(from, at);
    }
  }
  return undefined;
}

/** `text` with the arguments of every collapsing aggregation taken out. */
function withoutCollapsed(text: string): string {
  let rest = text;
  for (;;) {
    const found = new RegExp(COLLAPSING.source).exec(rest);
    if (found === null) return rest;
    const start = found.index + found[0].length;
    const inner = balancedFrom(rest, start);
    rest = `${rest.slice(0, found.index)}${inner === undefined ? "" : rest.slice(start + inner.length + 1)}`;
  }
}

/** Whether `expr` wraps an `agboss_cluster_*` series in a `sum` that no `max` / `min` / `avg` collapsed first. */
export function sumsClusterGauge(expr: string): boolean {
  for (const match of expr.matchAll(MULTIPLYING)) {
    const inner = balancedFrom(expr, match.index + match[0].length);
    if (inner !== undefined && withoutCollapsed(inner).includes("agboss_cluster_")) return true;
  }
  return false;
}

/** Every PromQL expression of a rules file or a dashboard: the `expr` of a rule, of a panel's target. */
function expressionsOf(file: ArtifactFile, text: string): readonly string[] {
  const parsed: unknown = file === "grafana-dashboard.json" ? JSON.parse(text) : parse(text);
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null)
      for (const [key, inner] of Object.entries(value)) {
        if (key === "expr" && typeof inner === "string") found.push(inner);
        else walk(inner);
      }
  };
  walk(parsed);
  return found;
}

/** The keys whose string is the name of a rule or a panel. */
const NAMING_KEYS: ReadonlySet<string> = new Set(["alert", "record", "title"]);

/** The names a document lists, for telling what drifted (a rule, a metric, a panel). */
function namesOf(file: ArtifactFile, text: string): readonly string[] {
  const parsed: unknown = file === "grafana-dashboard.json" ? JSON.parse(text) : parse(text);
  const names: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null)
      for (const [key, inner] of Object.entries(value)) nameOf(key, inner, names, walk);
  };
  walk(parsed);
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
  const parsed: unknown = file === "grafana-dashboard.json" ? JSON.parse(text) : parse(text);
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, inner]) => [key, sorted(inner)]),
    );
  };
  return JSON.stringify(sorted(parsed));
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
