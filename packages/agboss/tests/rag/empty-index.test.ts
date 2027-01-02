/**
 * "Never loaded" told apart from "no match": what a source is asked after a search that found nothing, what the failure
 * says and spends, the sources of the core that answer it, and the assembly rule for an index that cannot.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ragMeta } from "../../src/components/rag.js";
import { knowledgeRetrieveOf } from "../../src/components/rag-retrieval.js";
import type { RagStandIn } from "../../src/rag/loaded-read.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { describeServices, describeWorkflow } from "../../src/describe/describe-workflow.js";
import { workflowSnapshotOf } from "../../src/describe/snapshot.js";
import {
  CompositeHybridRagSource,
  EmptyIndexPolicy,
  Rag,
  RagScope,
  RagSource,
  SqliteFtsRagSource,
  type RagEmptyOptions,
  type RagIndexReport,
  type RagOptions,
  type RagRetrieval,
} from "../../src/rag/index.js";
import { assertIndexLoaded } from "../../src/rag/empty-index.js";
import { checkRags } from "../../src/rag/rag-checks.js";
import { isEmptyOf } from "../../src/rag/rag-source.js";
import { resolvedRetrievalOf } from "../../src/rag/retrieval-policy.js";
import { InMemoryVectorRagSource } from "../../src/testing/in-memory-vector-rag.js";
import { testUnit } from "../../src/testing/index.js";
import { workflowOf } from "../../src/testing/workflow-of.js";
import { usd } from "../../src/units/index.js";
import type { WorkflowServices } from "../../src/workflow.js";
import { inTenantFrame } from "../helpers/frame.js";
import { index, retrieve } from "./access.js";
import { bundleWith } from "./fixture.js";

const signal = new AbortController().signal;
const services = {
  router: () => {
    throw new Error("unused");
  },
} as WorkflowServices;

/** A source over nothing, its checks listed. */
class Bare extends RagSource {
  readonly asked: RagEmptyOptions[] = [];
  reads = 0;
  answer: RagRetrieval = { results: [] };
  protected override retrieve(): RagRetrieval {
    this.reads += 1;
    return this.answer;
  }
  protected override isEmpty(options: RagEmptyOptions): boolean {
    this.asked.push(options);
    return true;
  }
  override resolveScope(): string {
    return "org-7";
  }
}

const declared = (source: object, options: Partial<RagOptions> = {}) => {
  @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Tenant, topK: 2, ...options })
  class Declared extends Bare {}
  return { meta: ragMeta(Declared), source };
};

const search = (
  { meta, source }: ReturnType<typeof declared>,
  asked: { readonly signal?: AbortSignal; readonly filter?: unknown } = {},
  standIn?: RagStandIn,
) =>
  inTenantFrame("acme", () =>
    knowledgeRetrieveOf(
      meta,
      source,
      undefined,
      services,
      standIn,
    )("q", {
      topK: 2,
      signal,
      ...asked,
    }),
  );

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a search that found nothing", () => {
  it("asks the source by the scope's key, without the filter", async () => {
    const source = new Bare();

    const failed = await failureOf(search(declared(source), { filter: { lang: "en" } }));

    expect(failed).toBeInstanceOf(StepError.RagIndexEmpty);
    expect(source.asked).toStrictEqual([
      { signal, tenantId: "acme", scopeId: "acme", scope: RagScope.Tenant },
    ]);
  });

  it("carries what the search spent on the failure, under rag:<name>", async () => {
    const source = new Bare();
    source.answer = { results: [], costUsd: usd(0.25), tokens: 7 };

    const failed = (await failureOf(search(declared(source)))) as StepError.RagIndexEmpty;

    expect(failed.usage).toMatchObject([{ caller: "rag:docs-rag", costUsd: 0.25, inputTokens: 7 }]);
  });

  it("that was aborted meanwhile is an abort: the index is not asked", async () => {
    const controller = new AbortController();
    const source = new Bare();
    const standIn: RagStandIn = {
      retrieve: () => {
        controller.abort(new Error("stopped"));
        return Promise.resolve({ results: [] });
      },
      isEmpty: () => Promise.reject(new Error("asked")),
    };

    const failed = await failureOf(
      search(declared(source), { signal: controller.signal }, standIn),
    );

    expect(failed).toEqual(new Error("stopped"));
  });

  it("of a source, or a stand-in, that cannot tell is no match", async () => {
    class SearchApi extends RagSource {
      protected override retrieve(): RagRetrieval {
        return { results: [] };
      }
    }
    const standIn: RagStandIn = { retrieve: () => Promise.resolve({ results: [] }) };
    const bare = new Bare();

    expect((await search(declared(new SearchApi()))).results).toEqual([]);
    expect((await search(declared(bare), {}, standIn)).results).toEqual([]);
    expect(bare.asked).toEqual([]);
    expect(await isEmptyOf(new SearchApi(), { signal })).toBe(false);
  });

  it("any policy but Continue fails: a JS caller's typo does not answer without the documents", async () => {
    const typo = declared(new Bare(), { onEmptyIndex: "Continue" as never });
    const lenient = new Bare();

    expect(await failureOf(search(typo))).toBeInstanceOf(StepError.RagIndexEmpty);
    await search(declared(lenient, { onEmptyIndex: EmptyIndexPolicy.Continue }));
    expect(lenient.asked).toEqual([]);
  });

  it("a kept search of a replay answers as it was kept: neither the source nor its index is asked", async () => {
    const source = new Bare();
    const replay = { answerTo: () => Promise.resolve({ value: { results: [] } }) };
    const run = new DryRunScope({}, resolvedDryRun(true), undefined, () => new Date(0), replay);

    const kept = await inTenantFrame("acme", () =>
      inDryRun(run, () =>
        knowledgeRetrieveOf(
          declared(source).meta,
          source,
          undefined,
          services,
        )("q", {
          topK: 2,
          signal,
        }),
      ),
    );

    expect(kept.results).toEqual([]);
    expect([source.reads, source.asked]).toEqual([0, []]);
  });
});

describe("what the failure says", () => {
  it.each([
    [RagScope.Shared, "no documents — load", "agboss rag index --rag docs-rag"],
    [
      RagScope.Tenant,
      "no documents of this execution's tenant — load",
      "agboss rag index --rag docs-rag --tenant <id>",
    ],
    [
      RagScope.Owner,
      "no documents of this execution's owner — load",
      "agboss rag index --rag docs-rag --tenant <id> --scope <id>",
    ],
    [
      RagScope.Custom,
      "no documents of the scope this execution reads — load",
      "agboss rag index --rag docs-rag --tenant <id> --scope <id>",
    ],
  ])("%s: whose documents and the command, never an id", async (scope, said, command) => {
    const asked = { tenantId: "acme-corp", scopeId: "alice@example.com", scope, signal };
    const about = { rag: "docs-rag", hasIndex: true, isEmpty: () => Promise.resolve(true) };

    const failed = (await failureOf(
      assertIndexLoaded(about, { results: [] }, asked),
    )) as StepError.RagIndexEmpty;

    expect(failed).toMatchObject({ rag: "docs-rag", scope, command });
    expect(failed.message).toContain(said);
    expect(failed.message).toContain(`\`${command}\``);
    expect(JSON.stringify([failed.message, failed.details])).not.toMatch(/acme-corp|alice/u);
  });

  it("a shared corpus is asked with no scope", async () => {
    const asked: RagEmptyOptions[] = [];
    const isEmpty = (options: RagEmptyOptions) => {
      asked.push(options);
      return Promise.resolve(false);
    };

    await assertIndexLoaded({ rag: "r", hasIndex: true, isEmpty }, { results: [] }, { signal });

    expect(asked).toStrictEqual([{ signal }]);
  });

  it("a retrieval is passed on: the source answers for the arms it reads", async () => {
    const asked: RagEmptyOptions[] = [];
    const isEmpty = (options: RagEmptyOptions) => {
      asked.push(options);
      return Promise.resolve(false);
    };
    const retrieval = resolvedRetrievalOf({ topK: 2 });

    await assertIndexLoaded(
      { rag: "r", hasIndex: true, isEmpty },
      { results: [] },
      { signal, retrieval },
    );

    expect(asked).toStrictEqual([{ signal, retrieval }]);
  });

  it("a source that is filled another way has no command", async () => {
    const failed = (await failureOf(search(declared(new Bare())))) as StepError.RagIndexEmpty;

    expect(failed.command).toBeUndefined();
    expect(failed.message).toContain("load them into its source, or declare @Rag(");
  });
});

describe("the sources of the core", () => {
  const HYBRID = resolvedRetrievalOf({
    topK: 2,
    retrieval: { mode: "hybrid", dense: { embeddingModel: "m", dimensions: 2 } },
  } as never);
  if (HYBRID.mode !== "hybrid") throw new Error("hybrid");
  const DENSE = { mode: "dense", dense: HYBRID.dense } as const;
  const LEXICAL = { mode: "lexical", lexical: HYBRID.lexical } as const;
  const embedDocuments = (texts: readonly string[]) =>
    Promise.resolve({
      vectors: texts.map(() => Float32Array.from([1, 0])),
      tokens: 0,
      costUsd: usd(0),
      usage: [],
    });

  it("SqliteFtsRagSource: a folder with no documents is empty until the index is built over some", async () => {
    const directory = await mkdtemp(join(tmpdir(), "empty-index-"));
    const source = new SqliteFtsRagSource({ directory, path: join(directory, "fts.sqlite") });

    expect((await retrieve(source, "leave", { topK: 2, signal })).results).toEqual([]);
    expect(await isEmptyOf(source, { signal })).toBe(true);
    await writeFile(join(directory, "leave.md"), "Leave is twenty five days a year.");
    await index(source, { signal });
    expect(await isEmptyOf(source, { signal })).toBe(false);
    source.onDestroy();
  });

  it("InMemoryVectorRagSource: documents without vectors are empty for a retrieval by meaning", async () => {
    const source = new InMemoryVectorRagSource();
    source.put({}, [{ source: "a.md", text: "alpha" }]);
    await index(source, { signal });

    expect(await isEmptyOf(source, { signal })).toBe(false);
    expect(await isEmptyOf(source, { signal, retrieval: LEXICAL })).toBe(false);
    expect(await isEmptyOf(source, { signal, retrieval: DENSE })).toBe(true);
    expect(await isEmptyOf(source, { signal, retrieval: HYBRID })).toBe(true);
  });

  /** A composite whose parts hold `words` and `vectors` of one document each, or nothing. */
  async function compositeOf(holds: { readonly words: boolean; readonly vectors: boolean }) {
    const words = new InMemoryVectorRagSource();
    const vectors = new InMemoryVectorRagSource();
    const documents = [{ source: "a.md", text: "alpha" }];
    if (holds.words) words.put({}, documents);
    if (holds.vectors) vectors.put({}, documents);
    await index(words, { signal });
    await index(vectors, { signal, embedDocuments });
    return new CompositeHybridRagSource({ lexical: words, dense: vectors });
  }

  it.each([
    ["nothing", { words: false, vectors: false }, [true, true, true, true]],
    ["words only", { words: true, vectors: false }, [false, false, true, true]],
    ["vectors only", { words: false, vectors: true }, [true, true, false, true]],
    ["both", { words: true, vectors: true }, [false, false, false, false]],
  ])(
    "CompositeHybridRagSource holding %s: by the arms the retrieval reads (none declared, lexical, dense, hybrid)",
    async (_, holds, expected) => {
      const source = await compositeOf(holds);

      const answers = [await isEmptyOf(source, { signal })];
      for (const retrieval of [LEXICAL, DENSE, HYBRID])
        answers.push(await isEmptyOf(source, { signal, retrieval }));

      expect(answers).toEqual(expected);
    },
  );

  it("CompositeHybridRagSource asks each part its own arm, by the scope as given", async () => {
    const [lexical, dense] = [new Bare(), new Bare()];
    Object.defineProperty(lexical, "isEmpty", {
      value: (options: RagEmptyOptions) => {
        lexical.asked.push(options);
        return false;
      },
    });
    const scope = { tenantId: "t", scopeId: "s", scope: RagScope.Owner, signal };

    await isEmptyOf(new CompositeHybridRagSource({ lexical, dense }), {
      ...scope,
      retrieval: HYBRID,
    });

    expect(lexical.asked).toStrictEqual([{ ...scope, retrieval: LEXICAL }]);
    expect(dense.asked).toStrictEqual([{ ...scope, retrieval: DENSE }]);
  });
});

describe("[rag.empty-check-missing]: an index that cannot say it is empty", () => {
  @Rag({ name: "mute-rag", description: "Mute", scope: RagScope.Shared, topK: 1 })
  class Mute extends RagSource {
    protected override retrieve(): RagRetrieval {
      return { results: [] };
    }
    protected override index(): RagIndexReport {
      return { documents: 0, chunks: 0, skipped: 0 };
    }
  }
  @Rag({ name: "told-rag", description: "Tells", scope: RagScope.Shared, topK: 1 })
  class Told extends Mute {
    protected override isEmpty(): boolean {
      return true;
    }
  }
  @Rag({ name: "api-rag", description: "An API", scope: RagScope.Shared, topK: 1 })
  class Api extends RagSource {
    protected override retrieve(): RagRetrieval {
      return { results: [] };
    }
  }

  it("fails assembly, naming the base and its class; a source with isEmpty or no index passes", () => {
    let failed: unknown;
    try {
      checkRags([Mute, Told, Api]);
    } catch (error) {
      failed = error;
    }

    expect(failed).toBeInstanceOf(ConfigError.GraphRules);
    expect((failed as { violations: unknown }).violations).toEqual([
      {
        code: "rag.empty-check-missing",
        message: expect.stringContaining(
          "mute-rag: Mute has an index and no isEmpty — implement isEmpty(options)",
        ) as unknown,
        nodes: ["mute-rag"],
      },
    ]);
    expect(() => {
      checkRags([Told, Api]);
    }).not.toThrow();
  });

  it("a part of a composite is refused by name", () => {
    expect(() => new CompositeHybridRagSource({ lexical: new Mute(), dense: new Told() })).toThrow(
      "[rag.empty-check-missing] CompositeHybridRagSource: its part Mute has an index",
    );
    expect(() => new CompositeHybridRagSource({ lexical: new Told(), dense: new Mute() })).toThrow(
      "[rag.empty-check-missing] CompositeHybridRagSource: its part Mute has an index",
    );
  });
});

describe("the setting is shown and hashed", () => {
  const described = async (onEmptyIndex?: EmptyIndexPolicy) => {
    const options = onEmptyIndex === undefined ? {} : { onEmptyIndex };
    @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Tenant, topK: 2, ...options })
    class Docs extends Bare {}
    const bundle = await workflowOf(bundleWith(Docs, "context"));
    const { configHash } = workflowSnapshotOf(bundle, describeServices);
    return { text: describeWorkflow(bundle), configHash };
  };

  it("Continue only: the default, said or not, is the config it always was", async () => {
    const [unsaid, strict, lenient] = [
      await described(),
      await described(EmptyIndexPolicy.FailStep),
      await described(EmptyIndexPolicy.Continue),
    ];

    expect(unsaid.text).toContain("    rag: docs-rag (k 2, tenant)");
    expect(strict).toEqual(unsaid);
    expect(lenient.text).toContain("    rag: docs-rag (k 2, tenant, on empty index continue)");
    expect(lenient.configHash).not.toBe(unsaid.configHash);
  });
});

describe("testUnit(Rag, { documents })", () => {
  const documents = [{ source: "acme.md", tenantId: "acme", text: "Refunds take five days." }];
  const acme = { tenant: { tenantId: "acme" } };

  it("a scope none of the documents belongs to is an empty index, as in production", async () => {
    @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Tenant, topK: 2 })
    class Docs extends Bare {}
    const run = testUnit(Docs, { documents });

    await expect(run("refunds")).rejects.toBeInstanceOf(StepError.RagIndexEmpty);
    expect((await run("parcels", acme)).output).toEqual([]);
    expect((await run("refunds", acme)).output).toHaveLength(1);
  });
});
