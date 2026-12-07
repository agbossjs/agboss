import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { requireApplication } from "../../application/application.js";
import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { checkWorkflow } from "../../flow/analyse/analyse.js";
import { withChildWorkflows } from "../../flow/analyse/child-workflow.js";
import { sortedJson } from "../../flow/runtime/json.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { EvalCase } from "../suite/cases.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { ToolEvalMode, type EvalGiven } from "../suite/node-case.js";
import { VcrMode } from "../../testing/vcr-mode.js";
import { givenFromCassette, readToolCassette, toolClassesOf } from "./node-boundaries.js";

/** What a node's module is set up from: its workflow, the application's options it keeps, its model cassette, its `given`. */

/** The workflow of the application a router is a node of; undefined for none. */
export function workflowOfRouter(application: Class, router: Class): Class | undefined {
  const name = nameOf(router);
  const { workflows } = requireApplication(application, "runNodeSuite").options;
  return withChildWorkflows(workflows).find((workflow) =>
    [...(checkWorkflow(workflow).analysis?.graph.nodes.entries() ?? [])].some(
      ([node, found]) => node === name && found.declaration.kind === ComponentKind.Router,
    ),
  );
}

/** The application options a node run keeps: its prompts, contexts and policies — never its stores. */
export function moduleOptionsOf(application: Class): Record<string, unknown> {
  const { options } = requireApplication(application, "runNodeSuite");
  const keep = <K extends keyof typeof options>(key: K) =>
    options[key] === undefined ? {} : { [key]: options[key] };
  return {
    ...keep("promptVariables"),
    ...keep("tenantContext"),
    ...keep("executionContext"),
    ...keep("piiPolicies"),
    ...keep("guardrails"),
    ...keep("toolInterceptors"),
    ...keep("defaults"),
    ...keep("executionLimits"),
  };
}

/** The decision a node's answer is, as a step record keeps it: a class or a hash, never the value. */
export function decisionOf(variant: string | undefined, answer: unknown): string {
  if (variant !== undefined) return `variant:${variant}`;
  const hash = createHash("sha256")
    .update(sortedJson(answer ?? null))
    .digest("hex");
  return `answer:${hash.slice(0, 16)}`;
}

/** The `given` of a case; in `Cassette` mode the tool answers the suite's file records. */
export function givenOf(
  meta: EvalSuiteMeta,
  written: EvalCase,
  baseDir: string,
): EvalGiven | undefined {
  if (meta.toolEvalMode !== ToolEvalMode.Cassette || meta.toolCassette === undefined)
    return written.given;
  const declaration = meta.target === undefined ? undefined : declarationOf(meta.target);
  const tools =
    declaration?.kind === ComponentKind.Agent ? toolClassesOf(declaration.options.tools) : [];
  return {
    ...written.given,
    tools: givenFromCassette(readToolCassette(baseDir, meta.toolCassette), tools),
  };
}

const MODE_BY_TEXT = new Map<string, VcrMode>(Object.values(VcrMode).map((one) => [one, one]));

/** The model cassette (VCR) of the suite, when it names one. */
export function vcrOf(
  meta: EvalSuiteMeta,
  baseDir: string,
): { readonly vcr?: { cassetteName: string; dir: string; mode?: VcrMode } } {
  const cassette = meta.modelCassette;
  if (cassette === undefined) return {};
  const mode = cassette.mode === undefined ? undefined : MODE_BY_TEXT.get(cassette.mode);
  return {
    vcr: {
      cassetteName: cassette.name ?? meta.name,
      dir: resolve(baseDir, cassette.dir ?? "__cassettes__"),
      ...(mode === undefined ? {} : { mode }),
    },
  };
}
