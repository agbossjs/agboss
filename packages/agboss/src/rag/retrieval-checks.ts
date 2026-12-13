import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "../components/injection.js";
import { ragMeta, rerankedBy, type RagMeta } from "../components/rag.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import {
  capabilitiesOf,
  denseProblem,
  fusesNatively,
  hasRetrieveArms,
  lexicalProblem,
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
  violation("rag.unsupported-capability", `${name}: ${source} cannot serve ${message}`, [name]);

/** What a resolved policy asks of its source's capabilities: each arm, and a hybrid one's fusion. */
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
  const lexical = policy.mode === "dense" ? undefined : lexicalProblem(policy.lexical, declared);
  const dense = policy.mode === "lexical" ? undefined : denseProblem(policy.dense, declared);
  const fusion =
    policy.mode === "hybrid" &&
    !fusesNatively(declared, policy.fusion.strategy) &&
    !hasRetrieveArms(cls)
      ? policy.fusion.strategy
      : undefined;
  return [
    ...(lexical === undefined ? [] : [unsupported(name, source, `its lexical arm: ${lexical}`)]),
    ...(dense === undefined ? [] : [unsupported(name, source, `its dense arm: ${dense}`)]),
    ...(fusion === undefined
      ? []
      : [unsupported(name, source, `its ${fusion} fusion: neither nativeFusion nor retrieveArms`)]),
  ];
}

/** The candidates a `@Rag` fetches: its reranker's `candidates` when it reranks with a valid one, else `topK`. */
function candidatesOf(meta: RagMeta): number {
  const candidates = rerankedBy(meta)?.meta.candidates;
  return effectiveCandidateTopK({
    topK: meta.topK,
    ...(isCount(candidates) ? { candidates } : {}),
  });
}

/** Every retrieval violation of the knowledge bases, at once; none → nothing thrown. */
export function checkRetrievals(rags: readonly Class[]): void {
  const found = rags.flatMap((cls): Found => {
    const meta = ragMeta(cls);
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
