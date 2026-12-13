/**
 * #1551 AC2: the core's reference fusion — exact RRF (`k = 60`, custom weights) and weighted (`min-max`, `rank`,
 * the `max === min` edge) formulas, deterministic tie-breaking, keys and metadata kept, invalid policies refused.
 */
import { describe, expect, it } from "vitest";
import { fuseRetrievals, fusionKeyOf, fusionProblemOf } from "../../src/rag/fusion.js";
import type { RagSearchResultDto } from "../../src/rag/dto.js";
import type { ResolvedRagFusionPolicy } from "../../src/rag/retrieval-policy.js";

const r = (
  id: string,
  score?: number,
  extra: Partial<RagSearchResultDto> = {},
): RagSearchResultDto => ({
  id,
  source: id.split("#")[0] ?? id,
  text: `text of ${id}`,
  ...(score === undefined ? {} : { score }),
  ...extra,
});

const rrf = (lexical = 1, dense = 1, k = 60): ResolvedRagFusionPolicy => ({
  strategy: "rrf",
  k,
  weights: { lexical, dense },
});
const weighted = (
  lexical = 1,
  dense = 1,
  normalization: "min-max" | "rank" = "min-max",
): ResolvedRagFusionPolicy => ({
  strategy: "weighted",
  weights: { lexical, dense },
  normalization,
});

const scored = (results: readonly RagSearchResultDto[]) =>
  results.map((one) => [one.id, one.score] as const);

describe("#1551 AC2: reciprocal rank fusion", () => {
  it("w_lex / (k + rank_lex) + w_dense / (k + rank_dense), an absent arm adding 0", () => {
    const fused = fuseRetrievals(
      { lexical: [r("a#0", 9), r("b#0", 5)], dense: [r("b#0", 0.9), r("c#0", 0.1)] },
      rrf(),
      10,
    );
    expect(scored(fused)).toStrictEqual([
      ["b#0", 1 / 62 + 1 / 61],
      ["a#0", 1 / 61],
      ["c#0", 1 / 62],
    ]);
  });

  it("custom k and weights", () => {
    const fused = fuseRetrievals(
      { lexical: [r("a#0")], dense: [r("b#0"), r("a#0")] },
      rrf(2, 0.5, 10),
      5,
    );
    expect(scored(fused)).toStrictEqual([
      ["a#0", 2 / 11 + 0.5 / 12],
      ["b#0", 0.5 / 11],
    ]);
  });

  it("weights 1 / 0 and 0 / 1 put each arm's first first; an arm of weight 0 still orders by rank", () => {
    const arms = { lexical: [r("a#0"), r("b#0")], dense: [r("c#0"), r("d#0")] };
    expect(fuseRetrievals(arms, rrf(1, 0), 4).map((one) => one.id)).toStrictEqual([
      "a#0",
      "b#0",
      "c#0",
      "d#0",
    ]);
    expect(fuseRetrievals(arms, rrf(0, 1), 4).map((one) => one.id)).toStrictEqual([
      "c#0",
      "d#0",
      "a#0",
      "b#0",
    ]);
  });

  it("one arm empty, the other with k hits: that arm's order, the limit kept", () => {
    const fused = fuseRetrievals({ lexical: [], dense: [r("a#0"), r("b#0"), r("c#0")] }, rrf(), 2);
    expect(scored(fused)).toStrictEqual([
      ["a#0", 1 / 61],
      ["b#0", 1 / 62],
    ]);
    expect(fuseRetrievals({ lexical: [], dense: [] }, rrf(), 5)).toStrictEqual([]);
    expect(fuseRetrievals({ lexical: [r("a#0")], dense: [] }, rrf(), 0)).toStrictEqual([]);
  });

  it("a later duplicate within an arm is dropped: its first place is its rank", () => {
    const fused = fuseRetrievals({ lexical: [r("a#0"), r("b#0"), r("a#0")], dense: [] }, rrf(), 5);
    expect(scored(fused)).toStrictEqual([
      ["a#0", 1 / 61],
      ["b#0", 1 / 62],
    ]);
  });
});

describe("#1551 AC2: weighted fusion", () => {
  it("min-max normalizes each arm to [0, 1], then (w_lex · n_lex + w_dense · n_dense) / (w_lex + w_dense)", () => {
    const fused = fuseRetrievals(
      { lexical: [r("a#0", 20), r("b#0", 10), r("c#0", 0)], dense: [r("c#0", 0.8), r("a#0", 0.2)] },
      weighted(3, 1),
      5,
    );
    expect(scored(fused)).toStrictEqual([
      ["a#0", (3 * 1 + 1 * 0) / 4],
      ["b#0", (3 * 0.5) / 4],
      ["c#0", (3 * 0 + 1 * 1) / 4],
    ]);
  });

  it("all scores of an arm equal (max === min) normalize to 1, never NaN", () => {
    const fused = fuseRetrievals(
      { lexical: [r("a#0", 2), r("b#0", 2)], dense: [r("b#0", -1)] },
      weighted(),
      5,
    );
    expect(scored(fused)).toStrictEqual([
      ["b#0", 1],
      ["a#0", 0.5],
    ]);
    for (const one of fused) expect(Number.isNaN(one.score)).toBe(false);
  });

  it("rank normalization: 1 − (rank − 1) / count, raw scores ignored", () => {
    const fused = fuseRetrievals(
      {
        lexical: [r("a#0", 1), r("b#0", 1000), r("c#0", 5), r("d#0", 7)],
        dense: [r("d#0", 0.1), r("a#0", 0.9)],
      },
      weighted(1, 1, "rank"),
      5,
    );
    expect(scored(fused)).toStrictEqual([
      ["a#0", (1 + 0.5) / 2],
      ["d#0", (0.25 + 1) / 2],
      ["b#0", 0.75 / 2],
      ["c#0", 0.5 / 2],
    ]);
  });

  it("an arm with a result without a finite score is normalized by rank", () => {
    const fused = fuseRetrievals(
      { lexical: [r("a#0", 5), r("b#0")], dense: [r("c#0", Number.NaN), r("a#0", 1)] },
      weighted(1, 1),
      5,
    );
    expect(scored(fused)).toStrictEqual([
      ["a#0", (1 + 0.5) / 2],
      ["c#0", 1 / 2],
      ["b#0", 0.5 / 2],
    ]);
  });

  it("weights 1 / 0 and 0 / 1", () => {
    const arms = { lexical: [r("a#0", 3), r("b#0", 1)], dense: [r("b#0", 0.9), r("a#0", 0.1)] };
    expect(fuseRetrievals(arms, weighted(1, 0), 2).map((one) => one.id)).toStrictEqual([
      "a#0",
      "b#0",
    ]);
    expect(fuseRetrievals(arms, weighted(0, 1), 2).map((one) => one.id)).toStrictEqual([
      "b#0",
      "a#0",
    ]);
  });
});

describe("#1551 AC2: deterministic order and kept passages", () => {
  it("ties: best rank in either arm, then the dense rank", () => {
    // a and c tie on score (each first in one arm); a's best rank equals c's; c is dense-ranked first
    const tiedFirst = fuseRetrievals({ lexical: [r("a#0")], dense: [r("c#0")] }, rrf(), 5);
    expect(tiedFirst.map((one) => one.id)).toStrictEqual(["c#0", "a#0"]);
    const equal = fuseRetrievals(
      { lexical: [r("b#0", 1), r("a#0", 1)], dense: [] },
      weighted(1, 0, "min-max"),
      5,
    );
    expect(equal.map((one) => one.id)).toStrictEqual(["b#0", "a#0"]);
    const keyOnly = fuseRetrievals(
      { lexical: [r("z#0", 1)], dense: [r("y#0", 1)] },
      weighted(1, 1, "min-max"),
      5,
    );
    expect(keyOnly.map((one) => one.id)).toStrictEqual(["y#0", "z#0"]);
  });

  it("an equal score: the best rank in either arm decides before the dense rank", () => {
    // x, a and b each score 0.5: x and a are first in an arm, b only second; x is dense-ranked, a is not
    const fused = fuseRetrievals(
      { lexical: [r("a#0", 10)], dense: [r("x#0", 1), r("b#0", 1)] },
      weighted(1, 1),
      3,
    );
    expect(scored(fused)).toStrictEqual([
      ["x#0", 0.5],
      ["a#0", 0.5],
      ["b#0", 0.5],
    ]);
  });

  it("the same arms give the same list every time, whatever object identity", () => {
    const arms = () => ({
      lexical: [r("a#0", 1), r("b#0", 1), r("c#0", 1)],
      dense: [r("c#0", 1), r("b#0", 1), r("a#0", 1)],
    });
    expect(fuseRetrievals(arms(), rrf(), 3)).toStrictEqual(fuseRetrievals(arms(), rrf(), 3));
    expect(fuseRetrievals(arms(), rrf(), 3).map((one) => one.id)).toStrictEqual([
      "c#0",
      "a#0",
      "b#0",
    ]);
  });

  it("a passage without id is keyed by its source and text; metadata kept, the lexical copy first", () => {
    const lexicalCopy: RagSearchResultDto = {
      source: "doc.md",
      text: "same",
      title: "Doc",
      url: "https://x.test/doc",
      metadata: { lang: "en" },
      score: 3,
    };
    const denseCopy: RagSearchResultDto = {
      source: "doc.md",
      text: "same",
      title: "Other",
      score: 0.5,
    };
    const [only, ...rest] = fuseRetrievals(
      { lexical: [lexicalCopy], dense: [denseCopy] },
      rrf(),
      5,
    );
    expect(rest).toStrictEqual([]);
    expect(only).toStrictEqual({
      source: "doc.md",
      text: "same",
      title: "Doc",
      url: "https://x.test/doc",
      metadata: { lang: "en" },
      score: 2 / 61,
    });
    expect(fusionKeyOf(denseCopy)).toBe("doc.md\u0000same");
    expect(fusionKeyOf(r("x#3"))).toBe("x#3");
    // the dense arm's copy when only it has the passage
    const [dense] = fuseRetrievals({ lexical: [], dense: [denseCopy] }, rrf(), 1);
    expect(dense?.title).toBe("Other");
  });

  it("an invalid policy or limit is a TypeError", () => {
    const arms = { lexical: [r("a#0")], dense: [] };
    expect(() => fuseRetrievals(arms, rrf(1, 1, 0), 1)).toThrow(
      "fuseRetrievals: rrf k is 0, not a whole number from 1",
    );
    expect(() => fuseRetrievals(arms, rrf(-1, 1), 1)).toThrow(TypeError);
    expect(() => fuseRetrievals(arms, rrf(), -1)).toThrow(
      "fuseRetrievals: limit is -1, not a whole number from 0",
    );
    expect(() => fuseRetrievals(arms, rrf(), 1.5)).toThrow(TypeError);
  });

  it("fusionProblemOf names each problem; a valid policy has none", () => {
    expect(fusionProblemOf(rrf())).toBeUndefined();
    expect(fusionProblemOf(weighted(0, 1))).toBeUndefined();
    expect(fusionProblemOf(rrf(0, 0))).toBe("the weights add up to 0: one arm must count");
    expect(fusionProblemOf(rrf(1, Number.NaN))).toBe(
      "the dense weight is NaN, not a finite number from 0",
    );
    expect(fusionProblemOf(rrf(1, 1, 2.5))).toBe("rrf k is 2.5, not a whole number from 1");
    expect(fusionProblemOf(rrf(1, 1, 1))).toBeUndefined();
    expect(
      fusionProblemOf({
        strategy: "weighted",
        weights: { lexical: 1, dense: 1 },
        normalization: "z" as "rank",
      }),
    ).toBe(`normalization is z, not "min-max" or "rank"`);
    expect(fusionProblemOf(weighted(1, 1, "rank"))).toBeUndefined();
    expect(
      fusionProblemOf({
        strategy: "rrf",
        k: 60,
        weights: { lexical: "1" as never, dense: 1 },
      }),
    ).toBe("the lexical weight is 1, not a finite number from 0");
  });
});
