/**
 * #863 PR B: the identity of a knowledge base's data — its `@Rag({ version })` and its source's `fingerprint()` — and nothing
 * else: a source with neither is unpinned (`undefined`), one whose construction fails or that needs injected services is not
 * guessed at, and the instance made to ask is closed after.
 */
import { describe, expect, it } from "vitest";
import { Rag, RagScope, RagSource, type RagRetrieval } from "../../../src/rag/index.js";
import { ragIdentityOf } from "../../../src/eval/replay/world-rag.js";

const closed: string[] = [];
const none = (): RagRetrieval => ({ results: [] });

@Rag({ name: "plain", description: "x", scope: RagScope.Shared, topK: 1 })
class PlainRag extends RagSource {
  protected retrieve(): RagRetrieval {
    return none();
  }
}

@Rag({ name: "versioned-1", description: "x", scope: RagScope.Shared, topK: 1, version: "v1" })
class VersionedRag extends RagSource {
  protected retrieve(): RagRetrieval {
    return none();
  }
}

@Rag({ name: "versioned-2", description: "x", scope: RagScope.Shared, topK: 1, version: "v2" })
class VersionedTwoRag extends RagSource {
  protected retrieve(): RagRetrieval {
    return none();
  }
}

const fingerprinted = (value: string) => {
  @Rag({ name: "fp", description: "x", scope: RagScope.Shared, topK: 1 })
  class FingerprintedRag extends RagSource {
    protected retrieve(): RagRetrieval {
      return none();
    }
    override fingerprint(): Promise<string> {
      return Promise.resolve(value);
    }
    onDestroy(): void {
      closed.push(value);
    }
  }
  return FingerprintedRag;
};

@Rag({ name: "broken", description: "x", scope: RagScope.Shared, topK: 1 })
class BrokenRag extends RagSource {
  constructor() {
    super();
    throw new Error("cannot be built");
  }
  protected retrieve(): RagRetrieval {
    return none();
  }
}

describe("ragIdentityOf", () => {
  it("a source with neither a version nor a fingerprint is unpinned", async () => {
    expect(await ragIdentityOf(PlainRag)).toBeUndefined();
  });

  it("a version is an identity: the same version the same digest, another version another", async () => {
    const one = await ragIdentityOf(VersionedRag);

    expect(one).toMatch(/^[0-9a-f]{64}$/u);
    expect(await ragIdentityOf(VersionedRag)).toBe(one);
    expect(await ragIdentityOf(VersionedTwoRag)).not.toBe(one);
  });

  it("a fingerprint is an identity too, read from an instance that is closed after", async () => {
    const one = await ragIdentityOf(fingerprinted("a"));
    const two = await ragIdentityOf(fingerprinted("b"));

    expect(one).toMatch(/^[0-9a-f]{64}$/u);
    expect(two).not.toBe(one);
    expect(closed).toEqual(["a", "b"]);
  });

  it("a source that cannot be built is unpinned, never guessed", async () => {
    expect(await ragIdentityOf(BrokenRag)).toBeUndefined();
  });

  it("#1551: a declared retrieval is part of the identity; one that declares none keeps the 0.1.2 digest", async () => {
    const withRetrieval = (retrieval: Record<string, unknown>) => {
      @Rag({
        name: "hybrid",
        description: "x",
        scope: RagScope.Shared,
        topK: 1,
        version: "v1",
        ...retrieval,
      })
      class HybridRag extends RagSource {
        protected retrieve(): RagRetrieval {
          return none();
        }
      }
      return HybridRag;
    };
    const plain = await ragIdentityOf(VersionedRag);
    const dense = await ragIdentityOf(withRetrieval({ embeddingModel: "m", dimensions: 8 }));
    const hybrid = await ragIdentityOf(
      withRetrieval({
        retrieval: { mode: "hybrid", dense: { embeddingModel: "m", dimensions: 8 } },
      }),
    );
    const weighted = await ragIdentityOf(
      withRetrieval({
        retrieval: {
          mode: "hybrid",
          dense: { embeddingModel: "m", dimensions: 8 },
          fusion: { strategy: "weighted", weights: { lexical: 1, dense: 1 } },
        },
      }),
    );

    expect(await ragIdentityOf(withRetrieval({}))).toBe(plain);
    expect(new Set([plain, dense, hybrid, weighted]).size).toBe(4);
  });
});
