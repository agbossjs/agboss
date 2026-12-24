import { EXIT_CODES, type CliErrorKind } from "./errors.js";

/**
 * The layer of a code (#1464): every code `agboss explain` knows belongs to exactly one — the layer
 * that reports it, and so the exit code CI sees when it fails the run.
 *
 * - `language` — `agboss check`: a rule of the source (exit 3);
 * - `compatibility` — `agboss check --against`: a contract against another build's snapshot (exit 6);
 * - `project-gate` — `agboss gate check` / `gate run`: what the repository, git or the process say (exit 7);
 * - `runtime` — an error a running application throws: no CLI exit code;
 * - `usage`, `conflict`, `quality`, `eval-blocked`, `outcome-unknown`, `unverified`, `internal` — the other ways a command
 *   ends (#1494): a wrong command line (2), a file that exists (4), an eval that regressed (5) or was stopped (8),
 *   a remote change whose answer was lost (9), manifests that leave something open (10), a bug (1).
 */
export type CodeLayer =
  | "language"
  | "compatibility"
  | "project-gate"
  | "runtime"
  | "usage"
  | "conflict"
  | "quality"
  | "eval-blocked"
  | "outcome-unknown"
  | "unverified"
  | "internal";

/** The CLI exit code a failing code of the layer ends a command with; `runtime` ends none. */
export const EXIT_CODE_OF_LAYER: Readonly<Record<CodeLayer, number | undefined>> = {
  language: EXIT_CODES.language,
  compatibility: EXIT_CODES.compatibility,
  "project-gate": EXIT_CODES.gate,
  runtime: undefined,
  usage: EXIT_CODES.usage,
  conflict: EXIT_CODES.conflict,
  quality: EXIT_CODES.quality,
  "eval-blocked": EXIT_CODES["eval-blocked"],
  "outcome-unknown": EXIT_CODES["outcome-unknown"],
  unverified: EXIT_CODES.unverified,
  internal: EXIT_CODES.internal,
};

/** The layer of a command failure by its kind: the gate's kind is the project gate's layer. */
export const LAYER_OF_KIND: Readonly<Record<CliErrorKind, CodeLayer>> = {
  internal: "internal",
  usage: "usage",
  language: "language",
  conflict: "conflict",
  quality: "quality",
  compatibility: "compatibility",
  gate: "project-gate",
  "eval-blocked": "eval-blocked",
  "outcome-unknown": "outcome-unknown",
  unverified: "unverified",
};

/** Rule codes the project gate reports, by prefix: the repository, the process, the skills' sync. */
const GATE_PREFIXES: readonly string[] = [
  "vcr.",
  "environment.",
  "skills.",
  "gates.",
  "gate.",
  "retention.",
];

/** Model codes only `gate check --models` finds: they come from what a provider lists. */
/** The test-presence codes of the gate (#997): `[test.*]` of a component without a test. */
const GATE_TEST_CODES: ReadonlySet<string> = new Set([
  "test.missing",
  "test.incomplete",
  "test.agent-needs-test-agent",
]);

const GATE_MODEL_CODES: ReadonlySet<string> = new Set([
  "model.no-matching-endpoint",
  "model.unknown-model",
  "model.unpinned-alias",
  "model.unsupported-setting",
  "model.unsupported-input",
  "model.no-price",
  "model.fallback-no-price",
]);

/** A code of the gate whose prefix says otherwise: a package.json that is not valid is the source's. */
const LANGUAGE_EXCEPTIONS: ReadonlySet<string> = new Set(["skills.setting-invalid"]);

/** The layer an assembly or check rule belongs to. */
export function ruleLayerOf(code: string): CodeLayer {
  if (LANGUAGE_EXCEPTIONS.has(code)) return "language";
  if (code.startsWith("federation.")) return "compatibility";
  if (
    GATE_MODEL_CODES.has(code) ||
    GATE_TEST_CODES.has(code) ||
    GATE_PREFIXES.some((prefix) => code.startsWith(prefix))
  )
    return "project-gate";
  return "language";
}
