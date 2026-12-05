import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { componentOf } from "../../components/metadata.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { readCassette } from "../../testing/vcr-file.js";
import type { DtoClass } from "../../dto/types.js";
import { resolveTarget } from "../../flow/target-ref.js";
import { isWrapper } from "../../flow/dto-wrappers.js";
import { nodeKindOf } from "../suite/node-suite-rules.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import {
  EVAL_DRAFTS_KIND,
  EVAL_DRAFTS_SCHEMA_VERSION,
  EvalDraftSource,
  type EvalDraft,
  type EvalDraftUnresolved,
  type EvalDraftsFile,
} from "./draft.js";
import { draftsFromCassette } from "./seed-cassette.js";
import { structuralInputsOf } from "./seed-structural.js";

export * from "./draft.js";

/** What `seedSuite` takes. */
export interface SeedOptions {
  /** A VCR cassette file: its recorded runs of the node become drafts of what was observed. */
  readonly cassette?: string;
  /** At most this many structural inputs (default 5). */
  readonly count?: number;
}

/** The names of an agent's `@Tool` classes. */
function toolNamesOf(node: Class): readonly string[] {
  const declaration = declarationOf(node);
  if (declaration?.kind !== ComponentKind.Agent) return [];
  return (declaration.options.tools ?? []).flatMap((tool) =>
    componentOf(tool)?.kind === "tool" ? [nameOf(tool)] : [],
  );
}

/** The routes of a router, by component name. */
function routesOf(node: Class): readonly string[] {
  const declaration = declarationOf(node);
  if (declaration?.kind !== ComponentKind.Router) return [];
  return declaration.options.routes.map((route) =>
    nameOf(resolveTarget(typeof route === "function" ? route : route.target)),
  );
}

/** The DTO classes of an agent's `input` map: one structural input per DTO, field by field. */
function inputDtosOf(node: Class): Readonly<Record<string, DtoClass>> | undefined {
  const declaration = declarationOf(node);
  if (declaration?.kind !== ComponentKind.Agent) return undefined;
  const { input } = declaration.options;
  if (input === undefined || isWrapper(input)) return undefined;
  return input as Readonly<Record<string, DtoClass>>;
}

/** Structural drafts of an agent whose input is one DTO field: its valid inputs at their bounds. */
function structuralDrafts(node: Class, count: number) {
  const fields = Object.entries(inputDtosOf(node) ?? {});
  const [only] = fields;
  if (only === undefined || fields.length > 1)
    return {
      drafts: [] as EvalDraft[],
      unresolved: [
        {
          what: nameOf(node),
          reason: "no structural input: the node's input is not one DTO field",
        },
      ],
    };
  const [field, dto] = only;
  const { inputs, refused } = structuralInputsOf(dto, count);
  const drafts = inputs.map((value, index): EvalDraft => ({
    name: `${nameOf(node)}-structural-${String(index + 1)}`,
    source: EvalDraftSource.Structural,
    input: { [field]: value },
    needs: [],
  }));
  return {
    drafts,
    unresolved: refused.map((reason): EvalDraftUnresolved => ({ what: nameOf(node), reason })),
  };
}

/** A route no source reaches: listed as unresolved, no case written for it. */
function unresolvedRoutes(
  node: Class,
  drafts: readonly EvalDraft[],
): readonly EvalDraftUnresolved[] {
  const reached = new Set(
    drafts.flatMap((draft) => (draft.observed?.route === undefined ? [] : [draft.observed.route])),
  );
  return routesOf(node)
    .filter((route) => !reached.has(route))
    .map((route) => ({ what: `route ${route}`, reason: "no recorded run reaches it" }));
}

/** The drafts of a suite of one node (#870): from the cassette it names, and from its input DTO. */
export function seedSuite(meta: EvalSuiteMeta, options: SeedOptions = {}): EvalDraftsFile {
  const { target } = meta;
  const kind = nodeKindOf(meta);
  if (target === undefined || kind === undefined)
    throw new Error(`${meta.name}: eval seed seeds a suite of one node (@EvalSuite({ target }))`);
  const isRouter = kind === ComponentKind.Router;
  const fromCassette =
    options.cassette === undefined
      ? []
      : draftsFromCassette(readCassette(options.cassette).interactions, {
          node: target,
          isRouter,
          tools: toolNamesOf(target),
        });
  const structural = isRouter
    ? { drafts: [] as EvalDraft[], unresolved: [] as EvalDraftUnresolved[] }
    : structuralDrafts(target, options.count ?? 5);
  const drafts = [...fromCassette, ...structural.drafts];
  const unresolved = [
    ...structural.unresolved,
    ...(isRouter ? unresolvedRoutes(target, drafts) : []),
  ];
  return {
    kind: EVAL_DRAFTS_KIND,
    schemaVersion: EVAL_DRAFTS_SCHEMA_VERSION,
    suite: meta.name,
    target: nameOf(target),
    drafts,
    unresolved,
  };
}
