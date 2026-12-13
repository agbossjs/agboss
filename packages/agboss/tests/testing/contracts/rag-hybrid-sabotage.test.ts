/**
 * #1551 AC3 — the dense and hybrid cases of the RAG source contract bite: the sound in-memory hybrid source passes
 * every case, and each source broken one way fails exactly the cases of its rule — vectors that cross tenants, a
 * re-index that embeds unchanged documents, a fusion that ignores its weights.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FIXTURE = "rag-hybrid-sabotage.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FIXTURE]);
}, 120_000);

const casesOf = (target: string) =>
  run.cases.filter((found) => found.suites[0] === `RAG source contract (${target})`);

/** The failing cases of `target`'s suite, by the start of their names. */
const failedOf = (target: string): readonly string[] =>
  casesOf(target)
    .filter((found) => found.state === "fail")
    .map((found) => found.name.split(" — ")[0] ?? found.name);

const ISOLATION = "#1551: cross-tenant vector isolation";
const RRF_WEIGHTS = "#1551: rrf weights";
const WEIGHTED_WEIGHTS = "#1551: weighted weights";
const REINDEX = "#1551: $0 re-index";
const ERASURE = "#1551: deleteScope erases a scope's vectors too";

describe("#1551 AC3: a hybrid source that breaks a rule fails the RAG contract suite", () => {
  it("the sound in-memory hybrid source passes every case, none skipped (19)", () => {
    expect(casesOf("sound hybrid").map((found) => found.state)).toEqual(Array(19).fill("pass"));
  });

  it.each([
    ["leaks vectors across tenants", [ISOLATION, ERASURE]],
    ["re-embeds unchanged documents", [REINDEX]],
    ["ignores the fusion's weights", [RRF_WEIGHTS, WEIGHTED_WEIGHTS]],
  ])("a source that %s fails %j only", (target, expected) => {
    expect(failedOf(target)).toEqual(expected);
  });
});
