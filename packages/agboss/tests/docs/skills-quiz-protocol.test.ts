/**
 * #1662 AC1, AC2, AC4, AC5: the three shipped skills (`agboss`, `agboss-pipeline`, `agboss-evolve`) ask
 * before they decide a policy. The rules live in skills/agboss/references/00-quiz-protocol.md; this
 * test holds the skills to it: each links the protocol, the Day-0 quiz comes before the first
 * `agboss create`, the five gates are named with the settings they decide, and every question
 * template (a fenced `question` block) has context, terms, consequence, one question and 2-4 priced
 * options with the recommended one first. `problemsOf` is the checker; the last tests feed it skills
 * that break the protocol and expect it to name each break.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repo } from "./docs-check.js";

const ROOT = join(repo, "packages/agboss/skills");
const PROTOCOL = "agboss/references/00-quiz-protocol.md";
const DAY0 = "agboss-pipeline/playbooks/01-day0-and-static-gates.md";
const ENTRIES = ["agboss/SKILL.md", "agboss-pipeline/SKILL.md", "agboss-evolve/SKILL.md"];
const EVOLVE = [
  "agboss-evolve/playbooks/01-production-readiness-and-erasure.md",
  "agboss-evolve/playbooks/03-graph-refactoring-and-holds.md",
  "agboss-evolve/playbooks/05-model-upgrades-and-prompt-diets.md",
];
const REF09 = "agboss/references/09-persistence-k8s-and-deploy.md";
const GATES: Readonly<Record<string, readonly string[]>> = {
  G1: ["Compression.zstd()", "PayloadCompressor", 'observability: "summary"'],
  G2: ["runTtl", "historyTtl", "maxKeptTurns", "fullPayloadGraceWindow", "Ttl.Forever"],
  G3: ["@PiiPolicy", "piiSecret"],
  G4: ["@Budget", "loopPolicy", "holdPolicy"],
  G5: ["ExecutionRole"],
};
const LABELS = ["Situation:", "Why it matters:", "Words:", "Sets off:", "Question:", "Options:"];

type Files = Readonly<Record<string, string>>;

const shipped = (): Files => {
  const all = (dir: string): string[] => readdirSync(join(ROOT, dir)).map((f) => `${dir}/${f}`);
  const names = [
    ...ENTRIES,
    ...all("agboss/references"),
    ...all("agboss-pipeline/playbooks"),
    ...all("agboss-evolve/playbooks"),
  ];
  return Object.fromEntries(names.map((n) => [n, readFileSync(join(ROOT, n), "utf8")]));
};

/** The bodies of the fenced `question` blocks of a file. */
const blocksOf = (text: string): string[] =>
  [...text.matchAll(/^```question\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");

/** What is wrong with one question template (AC4): context, terms, consequence, one question, priced options. */
function questionProblems(body: string): string[] {
  const lines = body.trimEnd().split("\n");
  const at = LABELS.map((label) => lines.findIndex((l) => l.startsWith(label)));
  const problems = LABELS.filter((_, i) => (at[i] ?? -1) <= (at[i - 1] ?? -1)).map(
    (label) => `${label} is missing or out of order`,
  );
  if (/^[`[]/.test(lines[0] ?? "")) problems.push("starts with a code, not a sentence");
  if (!(lines[at[4] ?? 0] ?? "").trimEnd().endsWith("?"))
    problems.push("Question: is not one question");
  const options = lines.slice((at[5] ?? 0) + 1).filter((l) => /^\d\./.test(l));
  if (options.length < 2 || options.length > 4) problems.push("needs 2-4 options");
  if (!(options[0] ?? "").includes("(Recommended)"))
    problems.push("the first option is not (Recommended)");
  if (options.slice(1).some((o) => o.includes("(Recommended)")))
    problems.push("two options are (Recommended)");
  if (options.some((o) => !o.includes("👍") || !o.includes("👎")))
    problems.push("an option has no price");
  return problems;
}

/** Every way the skills break the quiz-first protocol. */
function problemsOf(files: Files): string[] {
  const problems: string[] = [];
  const text = (name: string): string => files[name] ?? "";
  for (const name of ENTRIES)
    if (!text(name).includes("00-quiz-protocol.md"))
      problems.push(`${name}: does not link the protocol`);
  if (!text("agboss/SKILL.md").includes("Ask, never guess policy defaults"))
    problems.push("agboss/SKILL.md: no Invariant 11");
  for (const section of ["Context first", "The language of the person", "never block"])
    if (!text(PROTOCOL).toLowerCase().includes(section.toLowerCase()))
      problems.push(`${PROTOCOL}: no "${section}"`);
  for (const [gate, words] of Object.entries(GATES)) {
    const part =
      text(PROTOCOL)
        .split(new RegExp(`\\*\\*${gate} `))[1]
        ?.split(/\n\n## |- \*\*G/)[0] ?? "";
    for (const word of words)
      if (!part.includes(word)) problems.push(`${PROTOCOL}: ${gate} lacks ${word}`);
  }
  const day0 = text(DAY0);
  const quiz = day0.indexOf("Step 0.5");
  const create = day0.indexOf("npx agboss create");
  if (quiz < 0 || (create >= 0 && quiz > create))
    problems.push(`${DAY0}: Step 0.5 is not before agboss create`);
  for (const [name, words] of [
    [
      DAY0,
      [
        "Compression",
        "runTtl",
        'observability: "summary"',
        "@PiiPolicy",
        "@Budget",
        "ExecutionRole",
      ],
    ],
    [REF09, ["Compression", "runTtl", 'observability: "summary"']],
  ] as const)
    for (const word of words)
      if (!text(name).includes(word)) problems.push(`${name}: lacks ${word}`);
  for (const name of EVOLVE)
    if (!text(name).includes("00-quiz-protocol.md")) problems.push(`${name}: no quiz checkpoint`);
  for (const [name, body] of Object.entries(files))
    for (const block of blocksOf(body))
      for (const problem of questionProblems(block)) problems.push(`${name}: question ${problem}`);
  for (const folder of ["agboss", "agboss-pipeline", "agboss-evolve"])
    if (
      !Object.entries(files).some(
        ([n, body]) => n.startsWith(`${folder}/`) && blocksOf(body).length > 0,
      )
    )
      problems.push(`${folder}: no question template`);
  return problems;
}

const withText = (name: string, edit: (text: string) => string): Files => {
  const files = shipped();
  return { ...files, [name]: edit(files[name] ?? "") };
};

describe("#1662: the shipped skills ask before they decide a policy", () => {
  it("all three shipped skills enforce the Quiz-First protocol and G1-G5 gates before headless scaffolding", () => {
    expect(problemsOf(shipped())).toEqual([]);
  });

  it("Day-0 playbook covers high-frequency payload compression, mandatory runTtl, observability: summary, and PII vs domain data", () => {
    const day0 = shipped()[DAY0] ?? "";
    expect(day0).toMatch(/G1[\s\S]*Compression\.zstd\(\)[\s\S]*observability: "summary"/);
    expect(day0).toMatch(/G2[\s\S]*runTtl[\s\S]*Ttl\.Forever/);
    expect(day0).toMatch(/G3[\s\S]*@PiiPolicy[\s\S]*prices or volumes/);
    expect(day0).toMatch(/G4[\s\S]*@Budget[\s\S]*G5[\s\S]*ExecutionRole/);
  });

  it("the protocol has the sections context first and language of the person, and every question template in the skills has context, consequence and terms", () => {
    const files = shipped();
    const protocol = files[PROTOCOL] ?? "";
    expect(protocol).toContain("## 4. Context first");
    expect(protocol).toContain("## 5. The language of the person");
    expect(protocol).toMatch(
      /do not understand[\s\S]*Explain again, shorter, with one concrete example/,
    );
    expect(protocol).toMatch(/first question,\s+before any other, is which language/);
    const blocks = Object.values(files).flatMap(blocksOf);
    expect(blocks.length).toBeGreaterThanOrEqual(8);
    expect(blocks.flatMap(questionProblems)).toEqual([]);
  });

  it("a skill that breaks the protocol fails the check, naming the break", () => {
    const unlinked = withText("agboss-evolve/SKILL.md", (t) =>
      t.replaceAll("00-quiz-protocol.md", "other.md"),
    );
    expect(problemsOf(unlinked)).toContain("agboss-evolve/SKILL.md: does not link the protocol");

    const late = withText(DAY0, (t) => t.replace("Step 0.5", "Step 9"));
    expect(problemsOf(late)).toContain(`${DAY0}: Step 0.5 is not before agboss create`);

    const noGate = withText(PROTOCOL, (t) => t.replaceAll("ExecutionRole", "Role"));
    expect(problemsOf(noGate)).toContain(`${PROTOCOL}: G5 lacks ExecutionRole`);

    const silentDefault = withText("agboss/SKILL.md", (t) =>
      t.replace("Ask, never guess policy defaults", "x"),
    );
    expect(problemsOf(silentDefault)).toContain("agboss/SKILL.md: no Invariant 11");
  });

  it("a question template that starts with a rule code, hides its price or has no context fails", () => {
    const good = blocksOf(shipped()[PROTOCOL] ?? "")[0] ?? "";
    expect(questionProblems(good)).toEqual([]);
    expect(
      questionProblems(good.replace("Situation: your", "`[limits.history-ttl-required]` your")),
    ).toContain("starts with a code, not a sentence");
    expect(questionProblems(good.replace(/^Why it matters:.*\n/m, ""))).toContain(
      "Why it matters: is missing or out of order",
    );
    expect(questionProblems(good.replace(/^Words:.*\n/m, ""))).toContain(
      "Words: is missing or out of order",
    );
    expect(questionProblems(good.replace(" · 👎", ""))).toContain("an option has no price");
    expect(questionProblems(good.replace(" (Recommended)", ""))).toContain(
      "the first option is not (Recommended)",
    );
    expect(questionProblems(good.replace("?\nOptions", ".\nOptions"))).toContain(
      "Question: is not one question",
    );
  });
});
