/**
 * #1631: `docs/comparison.md` compares AGBoss with Promptfoo, DeepEval and Langfuse, and every cell of every tool
 * carries a source link. This test holds the structure, so a cell added without a source, a missing verification
 * date or a README without the link fails before a reader finds it. The facts themselves are checked by hand against
 * the cited pages (the manual check M1 of the issue); `scripts/check-docs.mjs` checks the `agboss …` commands.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const repo = new URL("../../../../", import.meta.url);
const comparison = readFileSync(new URL("docs/comparison.md", repo), "utf8");
const readme = readFileSync(new URL("README.md", repo), "utf8");

const LINK = /\[[^\]]+\]\((?:https:\/\/|[^)\s]+\.md)[^)\s]*\)/u;
const TOOLS = ["AGBoss", "Promptfoo", "DeepEval (+ Confident AI)", "Langfuse"];

/** The cells of a table row, with `\|` kept inside its cell. */
function cellsOf(row: string): string[] {
  return row
    .replace(/^\s*\|/u, "")
    .replace(/\|\s*$/u, "")
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim());
}

function matrixRows(): { header: string[]; rows: string[][] } {
  const lines = comparison.split("\n");
  const start = lines.findIndex((line) => /^\|\s*Dimension\s*\|/u.test(line));
  expect(start, "a table whose header starts with Dimension").toBeGreaterThanOrEqual(0);
  const table: string[] = [];
  for (const line of lines.slice(start)) {
    if (!line.startsWith("|")) break;
    table.push(line);
  }
  return { header: cellsOf(table[0] ?? ""), rows: table.slice(2).map(cellsOf) };
}

describe("docs/comparison.md (#1631)", () => {
  it("AC1: every comparison cell carries a primary link", () => {
    const { header, rows } = matrixRows();
    expect(header).toEqual(["Dimension", ...TOOLS]);
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row, `row "${row[0] ?? ""}" has a dimension and four tool cells`).toHaveLength(5);
      for (const [column, cell] of row.slice(1).entries())
        expect(cell, `${TOOLS[column] ?? ""}, row "${row[0] ?? ""}"`).toMatch(LINK);
    }
  });

  it("AC1: the links of a tool's column point to that tool's own sources", () => {
    const { rows } = matrixRows();
    const hosts = ["github.com/agbossjs/agboss", "promptfoo.dev", "deepeval.com", "langfuse.com"];
    for (const row of rows)
      for (const [column, cell] of row.slice(1).entries()) {
        const links = [...cell.matchAll(/\]\((https:\/\/[^)\s]+)\)/gu)].map((m) => m[1] ?? "");
        const host = column === 2 ? ["deepeval.com", "confident-ai.com"] : [hosts[column] ?? ""];
        expect(
          links.some((url) => host.some((h) => url.includes(h))),
          `${TOOLS[column] ?? ""}, row "${row[0] ?? ""}" links its own source`,
        ).toBe(true);
      }
  });

  it("AC1: every AGBoss link is pinned to a commit, never a moving branch", () => {
    const links = [
      ...comparison.matchAll(/\]\((https:\/\/github\.com\/agbossjs\/agboss\/[^)\s]+)\)/gu),
    ]
      .map((m) => m[1] ?? "")
      .filter((url) => url.includes("/blob/"));
    expect(links.length).toBeGreaterThan(0);
    for (const url of links) expect(url).toMatch(/\/blob\/[0-9a-f]{40}\//u);
  });

  it("0.1.4 accuracy: the AGBoss cells describe the intent scope, the signing order and the job summary, at one pinned commit", () => {
    const { rows } = matrixRows();
    const agboss = (dimension: RegExp): string =>
      rows.find((row) => dimension.test(row[0] ?? ""))?.[1] ?? "";
    const who = agboss(/^1\./u);
    const audit = agboss(/^2\./u);
    const reported = agboss(/^6\./u);

    for (const word of ["`scope.nodes`", "`scope.cases`", "`[eval.intent-scope]`"])
      expect(who, word).toContain(word);
    expect(audit).toContain("`[eval.intent-after-record]`");
    for (const word of ["`$GITHUB_STEP_SUMMARY`", "`permissions: contents: read`"])
      expect(reported, word).toContain(word);
    expect(reported).toMatch(/wiki\/CI\.md#the-job-summary\)/u);
    // the page no longer says the three changes were open
    expect(comparison).not.toMatch(/were open issues/u);
    // one commit for every AGBoss link: a page pinned to two says two things about one column
    const pins = new Set(
      [...comparison.matchAll(/agbossjs\/agboss\/(?:blob|commit)\/([0-9a-f]{40})/gu)].map(
        (m) => m[1],
      ),
    );
    expect(pins.size).toBe(1);
    expect(comparison).toContain(
      `[${[...pins][0]?.slice(0, 7) ?? ""}](https://github.com/agbossjs/agboss/commit/`,
    );
  });

  it("AC2: includes a plain section on where the peers lead", () => {
    const heading = /^## Where are Promptfoo, DeepEval, and Langfuse ahead.*\?$/mu.exec(comparison);
    expect(heading).not.toBeNull();
    const section = comparison.slice(heading?.index ?? 0).split(/\n## /u)[0] ?? "";
    for (const topic of [
      "annotation queues",
      "self-hosted",
      "red team",
      "pytest",
      "stars",
      "@agboss/langfuse",
    ])
      expect(section.toLowerCase(), topic).toContain(topic.toLowerCase());
    expect(comparison).toMatch(
      /^## How can I run AGBoss's gate and Langfuse's trace UI together\?$/mu,
    );
  });

  it("AC3: stamps the verification date and avoids absolutes", () => {
    expect(comparison).toMatch(/^Documentation verified: \d{4}-\d{2}-\d{2}$/mu);
    for (const url of [
      "https://www.promptfoo.dev/docs/integrations/ci-cd/",
      "https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd",
      "https://langfuse.com/docs/evaluation/experiments/experiments-ci-cd",
    ])
      expect(comparison).toContain(url);
    const prose = comparison.replace(/`[^`]*`/gu, "");
    for (const absolute of [
      /\bcannot\b/iu,
      /\bimpossible\b/iu,
      /\bnever (?:supports?|does)\b/iu,
      /\bno way to\b/iu,
    ])
      expect(prose).not.toMatch(absolute);
  });

  it("AC4: the README links to docs/comparison.md", () => {
    expect(readme).toMatch(/\]\(docs\/comparison\.md\)/u);
  });
});
