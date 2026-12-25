import {
  ConfigError,
  DecisionError,
  ExecutionError,
  FileError,
  GuardrailError,
  IdempotencyError,
  LimitError,
  OutboundCallError,
  PauseError,
  PiiError,
  StepError,
  ValidationError,
} from "@agboss/core";
import { A2AError } from "@agboss/core/a2a";
import { explainedRuleCodes, ruleExplanationOf } from "@agboss/core/internal";
import { McpError } from "@agboss/core/mcp";
import { StoreError } from "@agboss/core/stores";
import { statementLines, withStatement } from "./explain-statement.js";
import { CLI_CODES, type CliCode } from "./cli-codes.js";
import { EXIT_CODE_OF_LAYER, LAYER_OF_KIND, ruleLayerOf, type CodeLayer } from "./code-layers.js";

/**
 * What `agboss explain <code>` knows (#1325c): every assembly rule and check code of the skills'
 * catalog, and the code of every variant of every error family — `LimitError.Budget` is `limit.budget`.
 */

/** One code, explained. */
export interface Explanation {
  readonly code: string;
  /** `rule`: reported by `agboss check` before a run; `error`: thrown while it runs; `command`: what a command ends with (#1494); `event`: told in the log and the history of a run that goes on (#1621). */
  readonly kind: "rule" | "error" | "command" | "event";
  /** What it means, one or two sentences. */
  readonly means: string;
  /** How to fix it: `before → after`, when the catalog gives one. */
  readonly fix?: string;
  /** The error class that carries the code: `LimitError.Budget`. */
  readonly thrownAs?: string;
  /** The guarantee a rule serves, its grade and the release it appeared in (#1455); absent for an error code. */
  readonly statement?: import("@agboss/core/internal").RuleStatement;
  /** The one layer that reports the code (#1464): `language`, `compatibility`, `project-gate` or `runtime`. */
  readonly layer: CodeLayer;
  /** The exit code a command ends with when it fails on the code; absent for a `runtime` error. */
  readonly exitCode?: number;
}

/** A code, with the layer that reports it and the exit code of that layer. */
const layered = (
  explanation: Omit<Explanation, "layer" | "exitCode">,
  layer: CodeLayer,
): Explanation => {
  const exitCode = EXIT_CODE_OF_LAYER[layer];
  return { ...explanation, layer, ...(exitCode === undefined ? {} : { exitCode }) };
};

/** The error families, by name; each carries a constructor per variant, each with its `code`. */
const FAMILIES: Readonly<Record<string, object>> = {
  A2AError,
  ConfigError,
  DecisionError,
  ExecutionError,
  FileError,
  GuardrailError,
  IdempotencyError,
  LimitError,
  McpError,
  OutboundCallError,
  PauseError,
  PiiError,
  StepError,
  StoreError,
  ValidationError,
};

/** A constructor of a variant: its static `code`, and an instance's default sentence. */
const isVariant = (value: unknown): value is (new (options: object) => Error) & { code: string } =>
  typeof value === "function" && typeof Reflect.get(value, "code") === "string";

/** The sentence a variant says when it is thrown with no message of its own: the framework's, never made of a stored text. */
const sentenceOf = (variant: new (options: object) => Error): string => {
  const sentence = new variant({}).message;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}${sentence.endsWith(".") ? "" : "."}`;
};

/** The variants of every family: `{ code, thrownAs, sentence }`. */
function variantsOf(): readonly Explanation[] {
  return Object.entries(FAMILIES).flatMap(([family, constructor]) =>
    Object.entries(constructor).flatMap(([name, variant]): Explanation[] =>
      isVariant(variant)
        ? [
            layered(
              {
                code: variant.code,
                kind: "error",
                means: sentenceOf(variant),
                thrownAs: `${family}.${name}`,
              },
              "runtime",
            ),
          ]
        : [],
    ),
  );
}

/** What a run tells of without failing: its code in the log. */
const EVENTS: readonly Omit<Explanation, "layer" | "exitCode">[] = [
  {
    code: "compensation.undo-skipped",
    kind: "event",
    means:
      "An undo action of the flow did not run, because the step it undoes got its effect from another execution: that one made it under the same business key and still stands by it. The flow went on along the action's next edge; the step's record names the effect and the execution that made it (undoSkipped).",
    fix: "nothing to fix when two executions share a business key on purpose. Else give each its own: key: `charge:${orderId}` → key: `charge:${orderId}:${attemptId}`",
  },
];

/** Every code `agboss explain` knows, by code: a rule's row of the catalog, an error's family variant, or both; a run's event. */
export function explanationsOf(): ReadonlyMap<string, Explanation> {
  const known = new Map<string, Explanation>();
  for (const code of explainedRuleCodes()) {
    const row = ruleExplanationOf(code);
    if (row === undefined) continue;
    known.set(code, layered({ code, kind: "rule", ...row }, ruleLayerOf(code)));
  }
  for (const variant of variantsOf()) {
    const row = known.get(variant.code);
    // the catalog's words win where it has the code; the class that throws it is added
    // and so does its layer: a rule that is also thrown is reported by the layer of the rule
    known.set(
      variant.code,
      row === undefined ? variant : { ...row, kind: "error", thrownAs: variant.thrownAs },
    );
  }
  for (const event of EVENTS) known.set(event.code, layered(event, "runtime"));
  for (const cli of CLI_CODES) known.set(cli.code, withCommand(cli, known.get(cli.code)));
  return new Map([...known].map(([code, explanation]) => [code, withStatement(explanation)]));
}

/**
 * A command's failure code: the layer is the one its kind gives (the exit code a command ends with), the
 * words the catalog already has where it has the code, else the CLI's own.
 */
function withCommand(cli: CliCode, row: Explanation | undefined): Explanation {
  const layer = LAYER_OF_KIND[cli.kind];
  const base = row ?? {
    code: cli.code,
    kind: "command" as const,
    means: cli.means,
    ...(cli.fix === undefined ? {} : { fix: cli.fix }),
  };
  return layered({ ...base, ...(row === undefined ? {} : { kind: row.kind }) }, layer);
}

/** Who reports the code, in one phrase. */
function whereOf({ kind, layer }: Explanation): string {
  if (kind === "error") return "an error: the framework throws it while a workflow runs";
  if (kind === "command") return "a command failure: agboss ends the command with it";
  if (layer === "compatibility")
    return "a compatibility rule: `agboss check --against` reports it, against the snapshots of other builds";
  if (layer === "project-gate")
    return "a project-gate rule: `agboss gate check` and `agboss gate run` report it, from the repository and the process";
  return "an assembly rule: `agboss check`, `createApp` and `testWith` report it before any model call";
}

/** The lines `agboss explain <code>` prints. */
export function explanationLines(explanation: Explanation): readonly string[] {
  const { code, means, fix, thrownAs, layer, exitCode, statement } = explanation;
  const where = whereOf(explanation);
  return [
    `${code} — ${where}`,
    "",
    means,
    ...statementLines(statement),
    "",
    `Layer: ${layer}${exitCode === undefined ? "" : ` (a command that fails on it exits ${String(exitCode)})`}.`,
    ...(thrownAs === undefined
      ? []
      : [
          "",
          `Thrown as \`${thrownAs}\`: catch it with \`error instanceof ${thrownAs}\`, \`.onError(${thrownAs}, …)\` or \`switch (error.code)\`.`,
        ]),
    ...(fix === undefined ? [] : ["", "Before → after:", `  ${fix}`]),
  ];
}
