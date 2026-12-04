/** #1466 review round: files a case reads, a judge's model, uncanonical values, classes with code. */
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SurfaceError,
  canonicalJson,
  caseSurfaceOf,
  judgeFixturesPartOf,
  judgeSurfaceOf,
  suitePolicySurfaceOf,
  surfacesOfSuite,
} from "../../src/internal.js";
import { evalCase } from "../../src/eval/suite/cases.js";
import { ToolEvalMode } from "../../src/eval/suite/node-case.js";
import { EvalCascade } from "../../src/eval/suite/checks.js";
import type { EvalSuiteMeta } from "../../src/eval/suite/eval-suite.decorator.js";
import {
  AnswerGroundedJudge,
  DeskAgent,
  GetOrderTool,
} from "../flow/fixtures/eval-desk.fixture.js";

const suiteWith = (extra: Partial<EvalSuiteMeta>): EvalSuiteMeta => ({
  name: "s-eval-suite",
  target: DeskAgent,
  toolEvalMode: ToolEvalMode.Cassette,
  toolCassette: "c.tool-cassette.json",
  judges: [],
  cascade: EvalCascade.StopAtFirstFailure,
  cases: [evalCase({ name: "a", input: "x" })],
  ...extra,
});

describe("files a suite reads are digested by content (#1466 finding 1)", () => {
  it("swapping the tool cassette or the model cassette changes the surfaces; a missing file fails closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-surf-"));
    writeFileSync(join(dir, "c.tool-cassette.json"), "{}");
    mkdirSync(join(dir, "__cassettes__"));
    writeFileSync(join(dir, "__cassettes__", "s-eval-suite.cassette.json"), "[1]");
    const meta = suiteWith({ modelCassette: {} });
    const hashes = (): string[] => surfacesOfSuite(meta, {}, { dir }).map((one) => one.hash);
    const before = hashes();
    writeFileSync(join(dir, "c.tool-cassette.json"), '{"x":1}');
    const afterTool = hashes();
    expect(afterTool).not.toEqual(before);
    writeFileSync(join(dir, "__cassettes__", "s-eval-suite.cassette.json"), "[2]");
    expect(hashes()).not.toEqual(afterTool);
    expect(() => surfacesOfSuite(meta, {}, { dir: join(dir, "nowhere") })).toThrow(SurfaceError);
  });
});

describe("a declarative judge needs its model identity (finding 2)", () => {
  it("fails closed without it", () => {
    const record = { name: "j", deps: [], prompt: "./p.md" } as never;
    expect(() => judgeSurfaceOf(record, { promptIdentityDigest: "p" })).toThrow(/model identity/);
  });
});

describe("the canonical form refuses what it would collapse (finding 3)", () => {
  it("non-plain prototypes, native and bound functions throw; $-keys do not collide with tags", () => {
    class Box {
      readonly v = 1;
    }
    expect(() => canonicalJson({ b: new Box() })).toThrow(SurfaceError);
    expect(() => canonicalJson({ f: Math.max })).toThrow(SurfaceError);
    expect(() => canonicalJson({ f: (() => 1).bind(null) })).toThrow(SurfaceError);
    expect(canonicalJson({ $date: "2026-01-02T03:04:05.000Z" })).not.toBe(
      canonicalJson(new Date("2026-01-02T03:04:05Z")),
    );
    expect(canonicalJson({ $set: [1] })).not.toBe(canonicalJson(new Set([1])));
  });
});

describe("classes with code in a case's world and a sandbox (finding 5)", () => {
  it("a component in a case's world is its name; a sandbox stub is digested through the context and fails closed with none", () => {
    const written = evalCase({
      name: "a",
      input: "x",
      given: { tools: [{ tool: GetOrderTool, returns: [] }] },
    });
    const one = caseSurfaceOf({ name: "s" }, written, { sourceDigestOf: () => "v1" }).hash;
    const two = caseSurfaceOf({ name: "s" }, written, { sourceDigestOf: () => "v2" }).hash;
    expect(one).toBe(two);
    const meta = suiteWith({ toolCassette: undefined, sandbox: [GetOrderTool] });
    expect(suitePolicySurfaceOf(meta, { sourceDigestOf: () => "v1" }).hash).not.toBe(
      suitePolicySurfaceOf(meta, { sourceDigestOf: () => "v2" }).hash,
    );
    expect(() => suitePolicySurfaceOf(meta, { sourceDigestOf: () => undefined })).toThrow(
      SurfaceError,
    );
    expect(() => suitePolicySurfaceOf(meta, { sourceDigestOf: () => "v1" })).not.toThrow();
  });
});

describe("a judge's fixtures part (#871)", () => {
  it("is what the gate computes of the fixtures file it runs: the same text, the same part", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-fixt-"));
    mkdirSync(join(dir, "judges"));
    const text = '{"id":"a","kind":"mustPass"}\n\n{"id":"b","kind":"mustFail"}\n';
    writeFileSync(join(dir, "judges", "answer-grounded-judge.fixtures.jsonl"), text);
    writeFileSync(join(dir, "c.tool-cassette.json"), "{}");
    const meta = suiteWith({ judges: [AnswerGroundedJudge] });

    const surface = surfacesOfSuite(meta, { sourceDigestOf: () => "d" }, { dir }).find(
      (one) => one.itemId === "judge:answer-grounded-judge",
    );

    expect(surface?.parts.fixtures).toBe(judgeFixturesPartOf(text));
    expect(judgeFixturesPartOf(text.replace('"b"', '"c"'))).not.toBe(judgeFixturesPartOf(text));
  });
});
