import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "../components/injection.js";
import { componentOf, requireComponent } from "../components/metadata.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import {
  capabilitiesOf,
  fusesNatively,
  hasRetrieveArms,
  type RagCapabilities,
} from "./capabilities.js";
import {
  isCount,
  isObject,
  LEXICAL_KINDS,
  shapeViolations,
  STRATEGIES,
  type Declared,
  type Found,
} from "./retrieval-shape-checks.js";
import {
  effectiveCandidateTopK,
  resolvedRetrievalOf,
  type ResolvedRagDense,
  type ResolvedRagLexical,
  type ResolvedRagRetrievalPolicy,
} from "./retrieval-policy.js";

/**
 * The retrieval of knowledge bases at assembly (#1551), all at once: its shape (`[rag.invalid-retrieval]`, a vector
 * length `[rag.invalid-dimensions]`), its fusion (`[rag.invalid-fusion]`), then what its source's `static
 * capabilities` serve (`[rag.unsupported-capability]`) — a `@Rag` that asks more than its backend serves fails
 * here, never runs on with less.
 */

/** Whether `value` is absent or a list of only `allowed` values. */
const isListOf = (value: unknown, allowed: readonly string[]): boolean =>
  Array.isArray(value) && value.every((one) => allowed.includes(one as string));

/** Whether the declared capabilities have the shape `RagCapabilities` says. */
function capabilitiesProblem(capabilities: unknown): string | undefined {
  if (!isObject(capabilities)) return "no RagCapabilities object";
  const { lexical, dense, nativeFusion, metadataFilter } = capabilities;
  if (!isListOf(lexical, LEXICAL_KINDS)) return "lexical is no list of lexical kinds";
  if (typeof dense !== "boolean" && !isObject(dense))
    return "dense is not true, false or an object";
  if (nativeFusion !== undefined && !isListOf(nativeFusion, STRATEGIES))
    return "nativeFusion is no list of fusion strategies";
  if (typeof metadataFilter !== "boolean") return "metadataFilter is no boolean";
  return undefined;
}

const unsupported = (name: string, source: string, message: string): RuleViolation =>
  violation("rag.unsupported-capability", `${name}: ${message} — ${source} does not serve it`, [
    name,
  ]);

function lexicalCapability(
  name: string,
  source: string,
  lexical: ResolvedRagLexical,
  capabilities: RagCapabilities,
): Found {
  if (lexical.kind !== undefined && !capabilities.lexical.includes(lexical.kind))
    return [unsupported(name, source, `lexical retrieval by ${lexical.kind}`)];
  if (capabilities.lexical.length === 0) return [unsupported(name, source, `lexical retrieval`)];
  return [];
}

function denseCapability(
  name: string,
  source: string,
  dense: ResolvedRagDense,
  capabilities: RagCapabilities,
): Found {
  const served = capabilities.dense;
  if (served === false)
    return [unsupported(name, source, `dense retrieval (by ${dense.embeddingModel})`)];
  if (served === true) return [];
  const found: Found = [];
  const { maxDimensions, similarities } = served;
  if (maxDimensions !== undefined) {
    if (dense.dimensions === undefined)
      found.push(
        unsupported(
          name,
          source,
          `vectors of an undeclared length (it holds at most ${String(maxDimensions)}: declare dimensions)`,
        ),
      );
    else if (dense.dimensions > maxDimensions)
      found.push(
        unsupported(
          name,
          source,
          `vectors of ${String(dense.dimensions)} dimensions (at most ${String(maxDimensions)})`,
        ),
      );
  }
  if (similarities !== undefined && !similarities.includes(dense.similarity))
    found.push(unsupported(name, source, `${dense.similarity} similarity`));
  return found;
}

/** What a resolved policy asks of its source's capabilities. */
function capabilityViolations(name: string, cls: Class, policy: ResolvedRagRetrievalPolicy): Found {
  const source = cls.name;
  const declared = capabilitiesOf(cls);
  const problem = capabilitiesProblem(declared);
  if (problem !== undefined)
    return [
      violation(
        "rag.unsupported-capability",
        `${name}: ${source}.capabilities is malformed — ${problem}`,
        [name],
      ),
    ];
  const found: Found = [];
  if (policy.mode !== "dense")
    found.push(...lexicalCapability(name, source, policy.lexical, declared));
  if (policy.mode !== "lexical")
    found.push(...denseCapability(name, source, policy.dense, declared));
  if (policy.mode === "hybrid") {
    const { strategy } = policy.fusion;
    if (!fusesNatively(declared, strategy) && !hasRetrieveArms(cls))
      found.push(
        unsupported(name, source, `${strategy} fusion (neither nativeFusion nor retrieveArms)`),
      );
  }
  return found;
}

/** The candidates a `@Rag` fetches: its reranker's `candidates` when it reranks with a valid one, else `topK`. */
function candidatesOf(meta: { readonly topK: number; readonly reranker?: Class }): number {
  const reranker = meta.reranker === undefined ? undefined : componentOf(meta.reranker);
  const candidates = reranker?.kind === "reranker" ? reranker.meta.candidates : undefined;
  return effectiveCandidateTopK({
    topK: meta.topK,
    ...(isCount(candidates) ? { candidates } : {}),
  });
}

/** Every retrieval violation of the knowledge bases, at once; none → nothing thrown. */
export function checkRetrievals(rags: readonly Class[]): void {
  const found = rags.flatMap((cls): Found => {
    const meta = requireComponent(cls, "rag", "workflowOf").meta;
    const candidates = candidatesOf(meta);
    const declared: Declared = {
      name: meta.name,
      retrieval: meta.retrieval,
      embeddingModel: meta.embeddingModel,
      dimensions: meta.dimensions,
      candidates,
    };
    const shape = shapeViolations(declared);
    if (shape.length > 0) return shape;
    // a lexical @Rag that declares nothing asks only for lexical retrieval: the default of every source
    const policy = resolvedRetrievalOf({ ...meta, candidates });
    return capabilityViolations(meta.name, cls, policy);
  });
  if (found.length > 0) throw new ConfigError.GraphRules({ violations: found });
}
