/**
 * #700 AC2 — the RAG source contract bites: a sound connector passes every case, and each
 * connector broken one way fails exactly the cases of its rule — ignoring the tenant, folding its id,
 * appending on re-index, ignoring topK, ignoring the signal, reporting NaN.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { ragSourceContract } from "../../../src/testing/contracts/index.js";
import { memoryTarget } from "../../fixtures/contracts/rag-sources.js";
import { runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FIXTURE = "rag-sabotage.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FIXTURE]);
}, 120_000);

/** The failing cases of `target`'s suite, by the start of their names. */
/** The cases of `target`'s suite that ran: #1551's dense and hybrid cases skip a source that declares no capabilities. */
const ranOf = (target: string) =>
  run.cases.filter(
    (found) => found.suites[0] === `RAG source contract (${target})` && found.state !== "skip",
  );

/** The #1551 cases a source of no declared capabilities skips, by scope: 9 for a per-tenant one, 7 for a shared one. */
const skippedOf = (target: string) =>
  run.cases.filter(
    (found) => found.suites[0] === `RAG source contract (${target})` && found.state === "skip",
  );

const failedOf = (target: string): readonly string[] =>
  run.cases
    .filter((found) => found.suites[0] === `RAG source contract (${target})`)
    .filter((found) => found.state === "fail")
    .map((found) => found.name.split(" — ")[0] ?? found.name);

const ISOLATION = "#700 AC1: cross-tenant isolation";
const NEAR = "#700: near-identical tenant ids";
const REINDEX = "#700 AC3: re-index replaces";
const TOP_K = "#700: topK";
const ABORT = "#700: an aborted signal rejects retrieve and index";
const COST = "#700: cost";
const WELL_FORMED = "#700: every result has a non-empty text and source; a score is finite";
const SHARED_CORPUS = "#818 shared: one corpus";
const SHARED_REINDEX = "#818 shared: re-index replaces the corpus";
const EVERY_TENANT_SERVED = "#818 shared: a tenant it never saw";
const IDS =
  "#1519: every passage's id is `${source}#${chunkIndex}`, the same on every retrieval and after an unchanged re-index";
const DELETE_ONE = "#1519: deleteScope of one scope erases its passages only";
const DELETE_TENANT =
  "#1519: deleteScope with no scopeId erases every scope of the tenant (a tenant's erasure), never another tenant's";
const LOADED =
  "isEmpty: an index never built is empty; one with documents is not, whatever a query finds; one whose documents are all gone is empty again";
const OWN_SCOPE = "isEmpty: a scope is empty by its own documents only";
/** The cases whose retrievals find passages: each goes through the reranker. */
const RETRIEVING = [
  ISOLATION,
  NEAR,
  REINDEX,
  TOP_K,
  COST,
  WELL_FORMED,
  IDS,
  DELETE_ONE,
  DELETE_TENANT,
];

describe("#700 AC2: a connector that breaks a rule fails the RAG contract suite", () => {
  it("the sound source passes every case (12)", () => {
    expect(ranOf("sound").map((found) => found.state)).toEqual(Array(12).fill("pass"));
  });

  it("#1551: a source that declares no capabilities skips the dense and hybrid cases, saying so — never a pass", () => {
    const skipped = skippedOf("sound");
    expect(skipped).toHaveLength(9);
    for (const found of skipped)
      expect(found.note).toMatch(
        /^the source declares no static capabilities: its (dense|hybrid) .* is not proven/u,
      );
  });

  it("a source that keeps no index skips the cases of an empty one, saying so", () => {
    const notes = skippedOf("keeps no index").filter((found) => found.name.startsWith("isEmpty: "));
    expect(notes.map((found) => found.note)).toEqual(
      Array(2).fill(expect.stringMatching(/neither index nor isEmpty/u)),
    );
  });

  it("#799 AC2: a sound reranker in place passes every case (12)", () => {
    expect(ranOf("sound, reranked").map((found) => found.state)).toEqual(Array(12).fill("pass"));
  });

  it.each([
    // its re-index of one tenant replaces the other's too
    ["ignores the tenant", [ISOLATION, NEAR, REINDEX, DELETE_ONE, DELETE_TENANT, OWN_SCOPE]],
    ["folds the tenant id", [NEAR]],
    ["appends on re-index", [REINDEX, LOADED]],
    ["ignores topK", [TOP_K]],
    ["ignores the signal", [ABORT]],
    ["reports NaN", [COST]],
    [
      "ignores the tenant, reranked",
      [ISOLATION, NEAR, REINDEX, DELETE_ONE, DELETE_TENANT, OWN_SCOPE],
    ],
    ["changes its ids", [IDS]],
    ["erases every scope", [DELETE_ONE, DELETE_TENANT, OWN_SCOPE]],
    ["never says it is empty", [LOADED, OWN_SCOPE]],
    ["always says it is empty", [LOADED, OWN_SCOPE]],
    ["is empty by every scope", [OWN_SCOPE]],
    ["cannot tell", [LOADED, OWN_SCOPE]],
  ])("a source that %s fails %j only", (target, expected) => {
    expect(failedOf(target)).toEqual(expected);
  });

  it.each(["shared", "shared, reranked"])(
    "#818 AC5: a %s corpus passes the Shared cases and the cases of every scope (9)",
    (target) => {
      const cases = ranOf(target);
      expect(skippedOf(target)).toHaveLength(7);
      expect(cases.map((found) => found.name.split(" — ")[0])).toEqual([
        TOP_K,
        ABORT,
        COST,
        WELL_FORMED,
        SHARED_CORPUS,
        SHARED_REINDEX,
        EVERY_TENANT_SERVED,
        IDS.split(" — ")[0],
        LOADED,
      ]);
      expect(cases.map((found) => found.state)).toEqual(Array(9).fill("pass"));
    },
  );

  it("#818 AC5: a source that keys its corpus by the asker, declared Shared, reads nothing: the core hands it no scope id, so every case that retrieves fails", () => {
    expect(failedOf("shared, keyed by tenant")).toEqual([
      TOP_K,
      WELL_FORMED,
      SHARED_CORPUS,
      SHARED_REINDEX,
      EVERY_TENANT_SERVED,
      IDS,
      LOADED,
    ]);
  });

  // a reranker that fails quietly is never replaced by the retrieval's own order
  it.each(["a reranker that throws", "a reranker that returns no candidate"])(
    "#799 AC2: %s fails every case that retrieves",
    (target) => {
      expect(failedOf(target)).toEqual(RETRIEVING);
    },
  );
});

describe("#818: a scope the suite does not know runs no case — it is refused, never an empty pass", () => {
  it.each(["Everyone", "per_tenant", ""])("scope %j", (scope) => {
    expect(() => {
      ragSourceContract({ ...memoryTarget("odd"), scope: scope as never });
    }).toThrow(/scope is RagScope\.Shared, Tenant, Owner or Custom/u);
  });
});
