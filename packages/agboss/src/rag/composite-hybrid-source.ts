import { ConfigError } from "../core/error-families/config-errors.js";
import { usd } from "../units/index.js";
import {
  capabilitiesOf,
  denseProblem,
  lexicalProblem,
  type RagCapabilities,
} from "./capabilities.js";
import { arePartsEmpty, assertPartsTell } from "./composite-empty.js";
import { fuseRetrievals } from "./fusion.js";
import {
  canDeleteScope,
  deleteScopeOf,
  indexOf,
  isRagSource,
  RagSource,
  retrieveOf,
} from "./rag-source.js";
import type {
  ResolvedRagDense,
  ResolvedRagLexical,
  ResolvedRagRetrievalPolicy,
} from "./retrieval-policy.js";
import type {
  RagArmRetrievals,
  RagDeleteOptions,
  RagEmptyOptions,
  RagIndexOptions,
  RagIndexReport,
  RagRetrieval,
  RagRetrieveOptions,
} from "./types.js";

/** The two single-modality sources a `CompositeHybridRagSource` combines. */
export interface CompositeHybridParts {
  /** A source that retrieves by words (`capabilities.lexical` not empty): `SqliteFtsRagSource`, a BM25 index. */
  readonly lexical: RagSource;
  /** A source that retrieves by meaning (`capabilities.dense` not `false`): a vector store. */
  readonly dense: RagSource;
}

const unsupported = (message: string): ConfigError.Component =>
  new ConfigError.Component({ message: `[rag.unsupported-capability] ${message}` });

/** Sums two optional numbers: absent when both are. */
const sumOf = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

/** The lexical part's index options: the scope, the lexical arm of a hybrid policy, no `embedDocuments`. */
function lexicalIndexOptions(options: RagIndexOptions): RagIndexOptions {
  const { retrieval, signal, tenantId, scopeId, scope: declared } = options;
  const scope: RagIndexOptions = {
    signal,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(scopeId === undefined ? {} : { scopeId }),
    ...(declared === undefined ? {} : { scope: declared }),
  };
  return retrieval?.mode === "hybrid"
    ? { ...scope, retrieval: { mode: "lexical", lexical: retrieval.lexical } }
    : scope;
}

/** The dense part's index options: the scope, the dense arm of the policy and `embedDocuments`. */
function denseIndexOptions(options: RagIndexOptions): RagIndexOptions {
  const { retrieval, ...rest } = options;
  return retrieval === undefined || retrieval.mode === "lexical"
    ? rest
    : { ...rest, retrieval: { mode: "dense", dense: retrieval.dense } };
}

/** Both parts' index reports as one: the most documents, every chunk, the fewest skipped, the cost added. */
function joinedReports(given: readonly (RagIndexReport | undefined)[]): RagIndexReport {
  const reports = given.filter((one): one is RagIndexReport => one !== undefined);
  const costUsd = reports.reduce((sum, one) => sum + (one.costUsd ?? 0), 0);
  const tokens = reports.reduce<number | undefined>(
    (sum, one) => sumOf(sum, one.tokens),
    undefined,
  );
  return {
    documents: Math.max(0, ...reports.map((one) => one.documents)),
    chunks: reports.reduce((sum, one) => sum + one.chunks, 0),
    skipped: reports.length === 0 ? 0 : Math.min(...reports.map((one) => one.skipped)),
    costUsd: usd(costUsd),
    ...(tokens === undefined ? {} : { tokens }),
  };
}

/**
 * A hybrid knowledge base of two single-modality sources (#1551): words from `lexical`, meaning from `dense`, fused
 * by the core (`fuseRetrievals`: reciprocal rank fusion by default, or weighted). Both arms of one retrieval are
 * asked for the same scope — the call's `tenantId` and `scopeId`, as given — so a fusion never mixes two scopes'
 * passages; an index build and an erasure reach both.
 *
 * `@Rag({ …, retrieval: { mode: "hybrid", dense: { embeddingModel, dimensions } } }) class Docs extends
 * CompositeHybridRagSource { constructor() { super({ lexical: new SqliteFtsRagSource(…), dense: new MyVectors() }) } }`
 */
export class CompositeHybridRagSource extends RagSource {
  /** Words and meaning, fused by the core; each arm's own limits are checked on every call against its part. */
  static readonly capabilities: RagCapabilities = {
    lexical: ["bm25", "full-text"],
    dense: true,
    metadataFilter: false,
  };

  private readonly lexical: RagSource;
  private readonly dense: RagSource;

  constructor(parts: CompositeHybridParts) {
    super();
    const { lexical, dense } = parts;
    if (!isRagSource(lexical) || !isRagSource(dense))
      throw new ConfigError.Component({
        message: `CompositeHybridRagSource takes two RagSource instances: { lexical, dense }`,
      });
    if (capabilitiesOf(lexical.constructor).lexical.length === 0)
      throw unsupported(
        `CompositeHybridRagSource: its lexical part ${lexical.constructor.name} retrieves no words`,
      );
    if (capabilitiesOf(dense.constructor).dense === false)
      throw unsupported(
        `CompositeHybridRagSource: its dense part ${dense.constructor.name} holds no vectors`,
      );
    assertPartsTell([lexical, dense]);
    this.lexical = lexical;
    this.dense = dense;
  }

  /** A lexical or dense retrieval from its part; a hybrid one called directly runs both arms and fuses them. */
  protected override async retrieve(
    query: string,
    options: RagRetrieveOptions,
  ): Promise<RagRetrieval> {
    const policy = options.retrieval;
    if (policy === undefined || policy.mode === "lexical")
      return this.lexicalArm(query, options, policy?.lexical);
    if (policy.mode === "dense") return this.denseArm(query, options, policy.dense);
    const arms = await this.retrieveArms(query, {
      ...options,
      topK: Math.max(policy.candidatesPerArm, options.topK),
    });
    const results = fuseRetrievals(
      { lexical: arms.lexical.results, dense: arms.dense.results },
      policy.fusion,
      options.topK,
    );
    const costUsd = sumOf(arms.lexical.costUsd, arms.dense.costUsd);
    const tokens = sumOf(arms.lexical.tokens, arms.dense.tokens);
    return {
      results,
      ...(costUsd === undefined ? {} : { costUsd: usd(costUsd) }),
      ...(tokens === undefined ? {} : { tokens }),
    };
  }

  /** Both arms of a hybrid retrieval, at once, each from its part and for the call's scope only. */
  protected override async retrieveArms(
    query: string,
    options: RagRetrieveOptions,
  ): Promise<RagArmRetrievals> {
    const policy: ResolvedRagRetrievalPolicy | undefined = options.retrieval;
    if (policy?.mode !== "hybrid")
      throw unsupported(
        `CompositeHybridRagSource.retrieveArms: a hybrid retrieval policy is needed`,
      );
    const [lexical, dense] = await Promise.all([
      this.lexicalArm(query, options, policy.lexical),
      this.denseArm(query, options, policy.dense),
    ]);
    return { lexical, dense };
  }

  /** Builds both parts' index of the scope: words without vectors, vectors through `embedDocuments`. */
  protected override async index(options: RagIndexOptions): Promise<RagIndexReport> {
    const lexical = await indexOf(this.lexical, lexicalIndexOptions(options));
    const dense = await indexOf(this.dense, denseIndexOptions(options));
    return joinedReports([lexical, dense]);
  }

  /** Whether an arm the retrieval reads holds nothing (`arePartsEmpty`). */
  protected override isEmpty(options: RagEmptyOptions): Promise<boolean> {
    return arePartsEmpty(this.lexical, this.dense, options);
  }

  /** Erases the scope from both parts; a part that cannot erase refuses before anything changes. */
  protected override async deleteScope(options: RagDeleteOptions): Promise<number> {
    for (const part of [this.lexical, this.dense])
      if (!canDeleteScope(part))
        throw new ConfigError.Component({
          message: `CompositeHybridRagSource: its part ${part.constructor.name} has no deleteScope — an erasure is refused before anything changes`,
        });
    return (
      (await deleteScopeOf(this.lexical, options)) + (await deleteScopeOf(this.dense, options))
    );
  }

  /** Closes both parts with the application. */
  async onDestroy(): Promise<void> {
    for (const part of [this.lexical, this.dense]) {
      const { onDestroy } = part as { onDestroy?: () => unknown };
      if (typeof onDestroy === "function") await onDestroy.call(part);
    }
  }

  private lexicalArm(
    query: string,
    options: RagRetrieveOptions,
    lexical: ResolvedRagLexical | undefined,
  ): Promise<RagRetrieval> {
    // words need no vector: the lexical part is told only its own arm
    const rest = Object.fromEntries(
      Object.entries(options).filter(([key]) => key !== "queryVector" && key !== "retrieval"),
    ) as RagRetrieveOptions;
    if (lexical !== undefined) {
      const problem = lexicalProblem(lexical, capabilitiesOf(this.lexical.constructor));
      if (problem !== undefined)
        throw unsupported(
          `CompositeHybridRagSource: its lexical part ${this.lexical.constructor.name}: ${problem}`,
        );
    }
    return retrieveOf(this.lexical, query, {
      ...rest,
      ...(lexical === undefined ? {} : { retrieval: { mode: "lexical", lexical } }),
    });
  }

  private denseArm(
    query: string,
    options: RagRetrieveOptions,
    dense: ResolvedRagDense,
  ): Promise<RagRetrieval> {
    const problem = denseProblem(dense, capabilitiesOf(this.dense.constructor));
    if (problem !== undefined)
      throw unsupported(
        `CompositeHybridRagSource: its dense part ${this.dense.constructor.name}: ${problem}`,
      );
    if (options.queryVector === undefined)
      throw unsupported(`CompositeHybridRagSource: a dense retrieval without the query's vector`);
    return retrieveOf(this.dense, query, { ...options, retrieval: { mode: "dense", dense } });
  }
}
