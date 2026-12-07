import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  explainedRuleCodes,
  parseRuleCatalog,
} from "../../../src/core/diagnostics/rule-catalog.js";
import {
  GUARANTEE_TITLES,
  ruleStatementOf,
  rulesServing,
  statedRuleCodes,
  type StaticGuarantee,
} from "../../../src/core/diagnostics/rule-statements.js";
import { repo } from "../../docs/docs-check.js";

/**
 * #1455 AC3: every rule code names the guarantee it serves, or says it is a rule of naming or of
 * shape — and a warning is never a guarantee's. The table is `rule-statements.ts`; here it is held
 * against the two lists of codes there are (the catalog `agboss explain` reads, and the `RuleCode`
 * type), against the catalog's own "Warnings" table, and against the page that states S1-S9.
 */

const CATALOG = readFileSync(
  join(repo, "packages/agboss/skills/agboss/references/11-cli-studio-and-error-catalog.md"),
  "utf8",
);

/** The files that declare a rule code's literal: every `*rule-codes.ts` beside its rules, and the prompt and DTO problem types. */
const codeFiles = (): readonly string[] => [
  ...readdirSync(join(repo, "packages/agboss/src"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("rule-codes.ts"))
    .map((file) => join("packages/agboss/src", file)),
  "packages/agboss/src/components/prompt-problems.ts",
  "packages/agboss/src/dto/errors.ts",
];

/** The codes the `RuleCode` type lists (and the problem types of prompts and DTOs), as the source writes them. */
const ruleCodesOfType = (): readonly string[] =>
  codeFiles().flatMap((file) =>
    [
      ...readFileSync(join(repo, file), "utf8").matchAll(/"([a-z0-9-]+\.[a-z0-9.-]*[a-z0-9])"/gu),
    ].map((match) => match[1] ?? ""),
  );

const GUARANTEES = Object.keys(GUARANTEE_TITLES) as StaticGuarantee[];

describe("#1455 AC3: every rule code says what it serves", () => {
  it("every code of the catalog and of the RuleCode type has a statement, and no statement is stale", () => {
    // every row of the catalog, also the ones `explain` cannot parse into a before → after
    const rows = [...CATALOG.matchAll(/^\|\s*`\[([a-z0-9.-]+)\]`/gmu)].map((one) => one[1] ?? "");
    const known = new Set([...explainedRuleCodes(), ...rows, ...ruleCodesOfType()]);
    const stated = new Set(statedRuleCodes());

    expect([...known].filter((code) => !stated.has(code))).toEqual([]);
    expect([...stated].filter((code) => !known.has(code))).toEqual([]);
  });

  it("every guarantee S1-S9 is established by at least one rule", () => {
    for (const guarantee of GUARANTEES) expect(rulesServing(guarantee).length).toBeGreaterThan(0);
  });

  it("a warning serves no guarantee and keeps no assumption: only advice, or a code of another layer", () => {
    const warnings = statedRuleCodes().filter(
      (code) => ruleStatementOf(code)?.severity === "warning",
    );

    expect(warnings.length).toBeGreaterThan(5);
    for (const code of warnings)
      expect(["advice", "other-layer"], code).toContain(ruleStatementOf(code)?.serves);
  });

  it("the catalog's Warnings table lists only warnings, and a warning that became an error is not in it", () => {
    const section = CATALOG.split(/^## /mu).find((part) => part.startsWith("Warnings")) ?? "";
    const listed = [...parseRuleCatalog(section).keys()];

    expect(listed.length).toBeGreaterThan(5);
    for (const code of listed) expect(ruleStatementOf(code)?.severity, code).toBe("warning");
    for (const code of [
      "flow.committer-unreachable",
      "limits.max-steps-below-worst-case",
      "a2a.unpriced-foreign-peer",
      "pii.secret-required",
    ]) {
      expect(listed).not.toContain(code);
      expect(ruleStatementOf(code)?.severity).toBe("error");
    }
  });

  it("the three promoted warnings say so; each serves the guarantee that rests on it", () => {
    expect(ruleStatementOf("flow.committer-unreachable")).toMatchObject({
      serves: "S6",
      promotedIn: "0.1.2",
    });
    expect(ruleStatementOf("limits.max-steps-below-worst-case")).toMatchObject({
      serves: "S5",
      promotedIn: "0.1.2",
    });
    expect(ruleStatementOf("a2a.unpriced-foreign-peer")).toMatchObject({
      serves: "S8",
      promotedIn: "0.1.2",
    });
  });

  it("agboss explain's example: input.missing-on-path serves S2, an error since 0.1.0", () => {
    expect(ruleStatementOf("input.missing-on-path")).toEqual({
      serves: "S2",
      severity: "error",
      since: "0.1.0",
    });
    expect(ruleStatementOf("effect.undeclared")).toMatchObject({ serves: "S9", since: "0.1.2" });
    expect(ruleStatementOf("no.such-code")).toBeUndefined();
  });
});

describe("#1455 AC1: the page states S1-S9 and the rules that establish each", () => {
  const page = readFileSync(join(repo, "wiki/Guarantees.md"), "utf8");
  const sectionOf = (guarantee: StaticGuarantee): string => {
    const start = page.indexOf(`### ${guarantee} —`);
    const next = page.indexOf("\n### ", start + 1);
    const end = next === -1 ? page.indexOf("\n## ", start + 1) : next;
    return page.slice(start, end === -1 ? undefined : end);
  };

  it.each(GUARANTEES)("%s has its own section with its title", (guarantee) => {
    expect(sectionOf(guarantee)).toContain(`### ${guarantee} — ${GUARANTEE_TITLES[guarantee]}`);
  });

  it.each(GUARANTEES.filter((guarantee) => guarantee !== "S8"))(
    "%s's section names every rule code that serves it",
    (guarantee) => {
      const section = sectionOf(guarantee);

      for (const code of rulesServing(guarantee)) expect(section, code).toContain(`[${code}]`);
    },
  );

  it("S8's section points at the full list: its rules are too many to read in a table", () => {
    expect(sectionOf("S8")).toContain("agboss explain --list");
  });

  it("each section says what holds, what it assumes and what proves it", () => {
    for (const guarantee of GUARANTEES) {
      const section = sectionOf(guarantee);
      expect(section, guarantee).toMatch(/\*\*Holds:\*\*/u);
      expect(section, guarantee).toMatch(/\*\*Rules:\*\*/u);
      expect(section, guarantee).toMatch(/\*\*Assumes:\*\*/u);
      expect(section, guarantee).toMatch(/\*\*Proof:\*\*/u);
      expect(section, guarantee).toMatch(/\*\*Not reached:\*\*/u);
    }
  });
});
