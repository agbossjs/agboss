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
  G2: ["runTtl", "historyTtl", "keptHistory", "fullPayloadGraceWindow", "Ttl.Forever"],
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

const lineOf = (lines: readonly string[], at: number | undefined): string => lines[at ?? 0] ?? "";

/** What is wrong with the options of one question template: 2-4, each with its price, the first one recommended. */
function optionProblems(options: readonly string[]): string[] {
  const [first = "", ...rest] = options;
  const isRecommended = (option: string): boolean => option.includes("(Recommended)");
  const rules: readonly (readonly [boolean, string])[] = [
    [options.length < 2 || options.length > 4, "needs 2-4 options"],
    [!isRecommended(first), "the first option is not (Recommended)"],
    [rest.some(isRecommended), "two options are (Recommended)"],
    [options.some((o) => !o.includes("👍") || !o.includes("👎")), "an option has no price"],
  ];
  return rules.filter(([isBroken]) => isBroken).map(([, problem]) => problem);
}

/** What is wrong with one question template (AC4): context, terms, consequence, one question, priced options. */
function questionProblems(body: string): string[] {
  const lines = body.trimEnd().split("\n");
  const at = LABELS.map((label) => lines.findIndex((l) => l.startsWith(label)));
  const problems = LABELS.filter((_, i) => (at[i] ?? -1) <= (at[i - 1] ?? -1)).map(
    (label) => `${label} is missing or out of order`,
  );
  if (/^[`[]/.test(lineOf(lines, 0))) problems.push("starts with a code, not a sentence");
  if (!lineOf(lines, at[4]).trimEnd().endsWith("?")) problems.push("Question: is not one question");
  const options = lines.slice((at[5] ?? 0) + 1).filter((l) => /^\d\./.test(l));
  return [...problems, ...optionProblems(options)];
}

const textIn = (files: Files, name: string): string => files[name] ?? "";

/** The entries link the protocol, and Invariant 11 is there (AC1). */
function entryProblems(files: Files): string[] {
  const unlinked = ENTRIES.filter(
    (name) => !textIn(files, name).includes("00-quiz-protocol.md"),
  ).map((name) => `${name}: does not link the protocol`);
  return textIn(files, "agboss/SKILL.md").includes("Ask, never guess policy defaults")
    ? unlinked
    : [...unlinked, "agboss/SKILL.md: no Invariant 11"];
}

/** The protocol has its rules, and each gate names the settings it decides. */
function protocolProblems(files: Files): string[] {
  const protocol = textIn(files, PROTOCOL);
  const partOf = (gate: string): string =>
    protocol.split(new RegExp(`\\*\\*${gate} `))[1]?.split(/\n\n## |- \*\*G/)[0] ?? "";
  return [
    ...["Context first", "The language of the person", "never block"]
      .filter((section) => !protocol.toLowerCase().includes(section.toLowerCase()))
      .map((section) => `${PROTOCOL}: no "${section}"`),
    ...Object.entries(GATES).flatMap(([gate, words]) =>
      words
        .filter((word) => !partOf(gate).includes(word))
        .map((word) => `${PROTOCOL}: ${gate} lacks ${word}`),
    ),
  ];
}

/** The Day-0 quiz comes before the first `agboss create`. */
function dayZeroProblems(files: Files): string[] {
  const day0 = textIn(files, DAY0);
  const quiz = day0.indexOf("Step 0.5");
  const create = day0.indexOf("npx agboss create");
  return quiz < 0 || (create >= 0 && quiz > create)
    ? [`${DAY0}: Step 0.5 is not before agboss create`]
    : [];
}

const SETTINGS: Readonly<Record<string, readonly string[]>> = {
  [DAY0]: [
    "Compression",
    "runTtl",
    'observability: "summary"',
    "@PiiPolicy",
    "@Budget",
    "ExecutionRole",
  ],
  [REF09]: ["Compression", "runTtl", 'observability: "summary"'],
};

/** The pages name the settings a gate decides, and the Day-2 playbooks have a quiz checkpoint. */
const pageProblems = (files: Files): string[] => [
  ...Object.entries(SETTINGS).flatMap(([name, words]) =>
    words
      .filter((word) => !textIn(files, name).includes(word))
      .map((word) => `${name}: lacks ${word}`),
  ),
  ...EVOLVE.filter((name) => !textIn(files, name).includes("00-quiz-protocol.md")).map(
    (name) => `${name}: no quiz checkpoint`,
  ),
];

/** Every question template is whole, and each skill has one. */
const templateProblems = (files: Files): string[] => [
  ...Object.entries(files).flatMap(([name, body]) =>
    blocksOf(body)
      .flatMap(questionProblems)
      .map((problem) => `${name}: question ${problem}`),
  ),
  ...["agboss", "agboss-pipeline", "agboss-evolve"]
    .filter(
      (folder) =>
        !Object.entries(files).some(
          ([name, body]) => name.startsWith(`${folder}/`) && blocksOf(body).length > 0,
        ),
    )
    .map((folder) => `${folder}: no question template`),
];

/** Every way the skills break the quiz-first protocol. */
const problemsOf = (files: Files): string[] =>
  [entryProblems, protocolProblems, dayZeroProblems, pageProblems, templateProblems].flatMap(
    (rule) => rule(files),
  );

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

  it("the description loads the skill for a bare agboss create, and the entry asks language, then policies, then runs", () => {
    const entry = shipped()["agboss/SKILL.md"] ?? "";
    expect(/^description: (.*)$/m.exec(entry)?.[1]).toMatch(
      /BEFORE running any agboss command, `npx agboss create <name>`/,
    );
    expect(entry).toMatch(
      /## Before `npx agboss create`[\s\S]*\*\*Language\.\*\*[\s\S]*\*\*The policies\.\*\*[\s\S]*\*\*Only then\*\*[\s\S]*## The 11 invariants/,
    );
  });

  it("every new project is asked where it runs, and the trace of a large field is its own question", () => {
    const protocol = shipped()[PROTOCOL] ?? "";
    expect(protocol).toContain("Ask for every new project: one process");
    expect(protocol).toContain("two decisions, so two questions");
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

  it("AC3: implemented 0.1.4 capabilities are documented in shipped skills", () => {
    const files = shipped();
    const allText = Object.values(files).join("\n");
    const required = [
      "StepLogger",
      "agboss observability",
      "ExecutionRole",
      "app.enqueue",
      "@Schedule",
      "BedrockDriver",
      "AzureOpenAIDriver",
      "configureSecrets",
      "Compression",
      "runTtl",
      "app.simulate",
      "run --dry-run",
      "executions fork",
      "executions watch",
      "ChannelSimulator",
      "fuzzWorkflowPaths",
      "verifyCrashRecovery",
      "agboss pauses",
      "agboss threads",
      "agboss db",
      "agboss inspect",
      "agboss rename",
      "agboss remove",
      "agboss test",
      "mcp-cli",
      "--remote",
      "deploy generate",
      "deploy helm",
      "deploy check",
      "DatabaseAuthProvider",
      "CloudSqlIamAuth",
      "RdsIamAuth",
      "RedisIamAuth",
      "MongoIamAuth",
      "agboss experiments",
    ];
    expect(required.filter((term) => !allText.includes(term))).toEqual([]);

    const pb04 = files["agboss-pipeline/playbooks/04-ci-blueprints-and-attestation.md"] ?? "";
    for (const term of ["GITHUB_STEP_SUMMARY", "agboss observability", "agboss deploy"])
      expect(pb04, term).toContain(term);
  });

  it("AC5 (#1664): Playbook 7 covers Stage-2/3 agboss experiments rollout and untrusted --show-text previews", () => {
    const pb7 =
      shipped()["agboss-evolve/playbooks/07-interactive-reflection-and-experiments.md"] ?? "";
    for (const term of [
      "Stage 2",
      "Stage 3",
      "agboss experiments create",
      "agboss experiments gate",
      "agboss experiments step",
      "agboss experiments promote",
      "agboss experiments abort",
      "agboss experiments close",
      "--show-text",
      'origin: "production-trace"',
    ])
      expect(pb7, term).toContain(term);
  });
});
