/**
 * #305 AC1 / AC2: the project skills shipped with agboss (`packages/agboss/skills/agboss/`) are
 * checked by `npm run check:docs` like every doc — their snippets compile, one call per line — and
 * by scripts/docs/skills.mjs: SKILL.md's header is the package's version, every code they mention
 * exists, the matrix names (tests/skills/coverage.ts) are in their files and exported, and the error
 * catalog lists every `RuleCode` once it says it is complete.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SKILL_COVERAGE } from "../skills/coverage.js";
import { checkDocs, repo, scratch } from "./docs-check.js";

const SKILLS = join(repo, "packages/agboss/skills/agboss");
const SKILLS_ROOT = join(repo, "packages/agboss/skills");
const VERSION = (
  JSON.parse(readFileSync(join(repo, "packages/agboss/package.json"), "utf8")) as {
    version: string;
  }
).version;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Writes skill files (path inside `skills/<folder>/` → Markdown) into a fresh folder and checks them. */
function checkSkills(
  files: Readonly<Record<string, string>>,
  folder = "agboss",
): ReturnType<typeof checkDocs> {
  const dir = scratch();
  dirs.push(dir);
  const paths = Object.entries(files).map(([path, markdown]) => {
    const file = join(dir, "skills", folder, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, markdown);
    return file;
  });
  return checkDocs(dir, paths);
}

const fence = (...lines: string[]): string => ["```ts", ...lines, "```"].join("\n");
const FRONTMATTER = `name: agboss\ndescription: d\nlicense: Apache-2.0\nmetadata:\n  agboss-version: "${VERSION}"`;
const header = (version: string, frontmatter: string = FRONTMATTER): string =>
  `---\n${frontmatter}\n---\n\n<!-- agboss-skills-version: ${version} — managed by \`agboss check\`; edits here are replaced -->\n`;

// each test runs tsc over the written snippets: the whole skill takes 19-25 s alone, and ran past 120 s (147 s for
// the file) in a full gate with other gates beside it (#1225): the bound says "not hung"
describe("#305: the project skills in check:docs", { timeout: 300_000 }, () => {
  it("AC1: the shipped SKILL.md and its 13 references pass — header, codes, matrix coverage", async () => {
    const references = readdirSync(join(SKILLS, "references")).sort();
    const files = Object.fromEntries([
      ["SKILL.md", readFileSync(join(SKILLS, "SKILL.md"), "utf8")],
      ...references.map((name) => [
        `references/${name}`,
        readFileSync(join(SKILLS, "references", name), "utf8"),
      ]),
    ]) as Record<string, string>;

    const result = await checkSkills(files);

    expect(references).toHaveLength(13);
    // stderr may carry Node's warnings (SQLite in a compiled snippet), never a problem
    expect(result.stderr).not.toContain("Docs out of date");
    expect(result.status).toBe(0);
  });

  it("AC1: the matrix coverage names a list for SKILL.md and each of the 13 references", () => {
    const shipped = [
      "SKILL.md",
      ...readdirSync(join(SKILLS, "references")).map((name) => `references/${name}`),
    ].sort();

    expect(Object.keys(SKILL_COVERAGE).sort()).toEqual(shipped);
  });

  it("SKILL.md: the frontmatter first, then the header of the package's version", async () => {
    const result = await checkSkills({
      "SKILL.md": `${header("0.0.1")}\n# AGBoss\n\nseconds usd\n`,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`skills version 0.0.1, agboss is ${VERSION}`);
  });

  // #983 AC7: the frontmatter holds only what Claude Code, Codex, Cursor, Copilot and Gemini all accept
  describe("#983 AC7: the frontmatter subset", () => {
    const skill = (frontmatter: string) => ({
      "SKILL.md": `${header(VERSION, frontmatter)}\n# AGBoss\n\nseconds usd\n`,
    });

    it("AC7: a field outside name, description, license, compatibility, metadata fails", async () => {
      const result = await checkSkills(skill(`${FRONTMATTER}\nallowed-tools: Read`));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "frontmatter field allowed-tools is not one every agent accepts",
      );
    });

    it("AC7: a name that is not the folder name fails", async () => {
      const result = await checkSkills(skill(FRONTMATTER.replace("name: agboss", "name: other")));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("frontmatter name is the folder name agboss");
    });

    it("AC7: a metadata.agboss-version other than the package's fails", async () => {
      const result = await checkSkills(skill(FRONTMATTER.replace(VERSION, "0.0.1")));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `frontmatter metadata.agboss-version is 0.0.1, agboss is ${VERSION}`,
      );
    });

    it("AC7: a description over 1024 characters fails", async () => {
      const long = "x".repeat(1025);
      const result = await checkSkills(
        skill(FRONTMATTER.replace("description: d", `description: ${long}`)),
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("frontmatter description is 1–1024 characters (1025)");
    });
  });

  it("AC1: a matrix name missing from its file fails, naming the coverage list", async () => {
    const result = await checkSkills({ "references/12-end-to-end-recipes.md": "# Recipes\n" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "12-end-to-end-recipes.md: does not cover createApp (packages/agboss/tests/skills/coverage.ts)",
    );
  });

  it("an unknown [x.y] code fails; the error catalog is checked once it says it is complete", async () => {
    const names = SKILL_COVERAGE["references/11-cli-studio-and-error-catalog.md"] ?? [];
    const stub = `# CLI\n\n${names.join(" ")} \`[graph.dead-end]\`\n`;
    const draft = await checkSkills({ "references/11-cli-studio-and-error-catalog.md": stub });
    const complete = await checkSkills({
      "references/11-cli-studio-and-error-catalog.md": `<!-- agboss-skills-catalog: complete -->\n${stub}[graph.no-such-rule]\n`,
    });

    expect(draft.status).toBe(0);
    expect(complete.status).toBe(1);
    expect(complete.stderr).toContain("unknown code [graph.no-such-rule]");
    expect(complete.stderr).toContain("the error catalog misses [graph.not-a-node]");
    expect(complete.stderr).not.toContain("misses [graph.dead-end]");
  });

  it("AC2: a snippet that does not compile and a two-call line fail with file:line", async () => {
    const result = await checkSkills({
      "references/02-flow-dsl-all-combinations.md": [
        "# Flow",
        "",
        "Workflow onStart WorkflowStart WorkflowFinish WorkflowStartTextDto",
        "",
        fence(
          'import { onStart } from "@agboss/core";',
          "declare const A: never;",
          "onStart(A).toFinish(A);",
        ),
        "",
      ].join("\n"),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/02-flow-dsl-all-combinations\.md:8: .*newline-per-chained-call/);
  });

  it("a skill names only npx agboss … and npm test, never the repo's npm run or make", async () => {
    const result = await checkSkills({
      "references/10-testing-vcr-and-evals.md": "# Tests\n\ntestTool — run `npm run check`.\n",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "10-testing-vcr-and-evals.md:3: a skill names only npx agboss … and npm test",
    );
  });

  it("#395 S5: both command lines of a stale cassette pass; a wrong mode or variable does not", async () => {
    const passing = await checkSkills({
      "references/99-commands.md":
        "# Tests\n\ntestTool — `npx agboss gate check`, then `AGBOSS_VCR_MODE=record-stale npm test`.\n",
    });
    const failing = await checkSkills({
      "references/99-commands.md":
        "# Tests\n\ntestTool — `AGBOSS_VCR_MODE=STALE npm test`, `CI=1 npm test`, `npx agboss gate check --cassette`.\n",
    });

    expect(passing.stderr).not.toContain("Docs out of date");
    expect(passing.status).toBe(0);
    expect(failing.status).toBe(1);
    expect(failing.stderr).toContain(
      "AGBOSS_VCR_MODE=STALE is not one of record, replay, auto, record-stale",
    );
    expect(failing.stderr).toContain("npm test takes only AGBOSS_VCR_MODE (CI is not one)");
    expect(failing.stderr).toContain("`agboss gate check` has no option --cassette");
  });

  it("#1003 AC1/AC3: the shipped agboss-pipeline skill and its playbooks pass frontmatter, code, and CLI checks", async () => {
    const pipelineDir = join(SKILLS_ROOT, "agboss-pipeline");
    const playbooks = readdirSync(join(pipelineDir, "playbooks")).sort();
    const files = Object.fromEntries([
      ["SKILL.md", readFileSync(join(pipelineDir, "SKILL.md"), "utf8")],
      ...playbooks.map((name) => [
        `playbooks/${name}`,
        readFileSync(join(pipelineDir, "playbooks", name), "utf8"),
      ]),
    ]) as Record<string, string>;

    const result = await checkSkills(files, "agboss-pipeline");

    expect(playbooks.length).toBeGreaterThanOrEqual(4);
    expect(result.stderr).not.toContain("Docs out of date");
    expect(result.status).toBe(0);
  });

  it("#1003 AC1: a procedural skill with a mismatched folder name fails frontmatter validation", async () => {
    const result = await checkSkills(
      { "SKILL.md": `${header(VERSION)}\n# Pipeline\n` },
      "agboss-pipeline",
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("frontmatter name is the folder name agboss-pipeline");
  });

  it("#1032 AC1/AC2/AC3: the shipped agboss-evolve skill and its 5 playbooks pass check:docs and name no unreleased stretch commands", async () => {
    const evolveDir = join(SKILLS_ROOT, "agboss-evolve");
    const playbooks = readdirSync(join(evolveDir, "playbooks")).sort();
    const files = Object.fromEntries([
      ["SKILL.md", readFileSync(join(evolveDir, "SKILL.md"), "utf8")],
      ...playbooks.map((name) => [
        `playbooks/${name}`,
        readFileSync(join(evolveDir, "playbooks", name), "utf8"),
      ]),
    ]) as Record<string, string>;

    const result = await checkSkills(files, "agboss-evolve");

    expect(playbooks).toHaveLength(5);
    expect(result.stderr).not.toContain("Docs out of date");
    expect(result.status).toBe(0);
    const allText = Object.values(files).join("\n");
    for (const stretch of ["eval curate"]) expect(allText, stretch).not.toContain(stretch);
    // #1476 shipped `eval matrix` and #1477 `eval shadow-replay`, and the skill documents both (#1476 AC2, #1032 AC2).
    expect(allText).toContain("agboss eval matrix");
    expect(allText).toContain("agboss eval shadow-replay");
  });
});
