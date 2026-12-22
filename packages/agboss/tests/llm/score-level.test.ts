/**
 * #1703 (Spec answers 2, point 4): `ScoreAnswer.score` is the provider's finite fractional value in [0, levels-1];
 * `level` is the argmax of the provider's level probabilities, else `Math.round(score)` clamped to the range, a tie
 * going to the lower level; `levelBy` says which rule applied. Cassettes with integer scores still validate.
 */
import { describe, expect, it } from "vitest";
import { Decision } from "../../src/llm/decisions.js";
import { readDecision } from "../../src/llm/decision-response.js";

const questions = { q: Decision.score("How urgent?", ["none", "somewhat", "very"]) };
const asked = { caller: "tool:t", model: "m", questions };
const legend = { "0": "none", "1": "somewhat", "2": "very" };

const read = (answer: Record<string, unknown>) =>
  readDecision({ answers: { q: { type: "score", legend, confidence: 0.5, ...answer } } }, asked)
    .answers.q;

describe("#1703 AC2: the level of a fractional score", () => {
  it("a fractional score is accepted as the provider gave it, its level the argmax of the probabilities", () => {
    // what gemini-decision-2 answers: an expected value 1.73 and the level probabilities
    expect(read({ score: 1.73, probabilities: { "0": 0.03, "1": 0.2, "2": 0.77 } })).toMatchObject({
      type: "score",
      score: 1.73,
      level: 2,
      levelBy: "probabilities",
    });
  });

  it("the argmax wins over the rounded score", () => {
    expect(read({ score: 1.4, probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 } })).toMatchObject({
      level: 2,
      levelBy: "probabilities",
    });
  });

  it("a tie goes to the lower level", () => {
    expect(read({ score: 1.5, probabilities: { "0": 0.1, "1": 0.45, "2": 0.45 } })).toMatchObject({
      level: 1,
    });
  });

  it("without level probabilities the score is rounded, clamped to the range", () => {
    expect(read({ score: 1.4, probabilities: {} })).toMatchObject({ level: 1, levelBy: "rounded" });
    expect(read({ score: 1.6, probabilities: {} })).toMatchObject({ level: 2, levelBy: "rounded" });
    expect(read({ score: 0, probabilities: {} })).toMatchObject({ level: 0, levelBy: "rounded" });
  });

  it("an integer score of an older cassette validates and its level is that score", () => {
    expect(read({ score: 2, probabilities: { "2": 1 } })).toMatchObject({ score: 2, level: 2 });
  });

  it("a score outside [0, levels-1] is an invalid answer", () => {
    expect(() => read({ score: 2.01, probabilities: {} })).toThrow(/past its 3 levels/u);
    expect(() => read({ score: -0.1, probabilities: {} })).toThrow(/malformed/u);
    expect(() => read({ score: Number.NaN, probabilities: {} })).toThrow(/malformed/u);
  });

  it("a stored answer that already holds its level is read as it is", () => {
    expect(read({ score: 1.2, level: 1, levelBy: "rounded", probabilities: {} })).toMatchObject({
      level: 1,
      levelBy: "rounded",
    });
  });
});
