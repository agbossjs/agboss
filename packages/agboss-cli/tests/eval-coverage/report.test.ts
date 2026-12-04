/** #867: the coverage report told in words and as a page. */
import { describe, expect, it } from "vitest";
import { coverageOf } from "../../src/eval/node-coverage/build.js";
import { coveragePageOf } from "../../src/eval/node-coverage/html.js";
import { coverageLinesOf, ms, rateText } from "../../src/eval/node-coverage/lines.js";
import { CaseCoverageState } from "../../src/eval/node-coverage/model.js";
import { coverageSectionOf } from "../../src/eval/ui/coverage-section.js";
import {
  approved,
  evidenceCase,
  evidenceOf,
  figures,
  GRAPH,
  nodeSuite,
  stateOf,
  workflowSuite,
} from "./fixtures.js";

const report = coverageOf(
  {
    workflows: GRAPH,
    suites: [
      workflowSuite([approved("e2e"), stateOf("old", CaseCoverageState.Stale)], {
        draftFile: { drafts: 2, unresolved: 1 },
      }),
      nodeSuite("refund-eval-suite", "refund-agent", [approved("isolated", { isUnsigned: true })]),
    ],
    evidence: [
      evidenceOf("support-eval-suite", {
        e2e: evidenceCase(
          {
            "triage-router": figures({ replayed: 2 }),
            "faq-agent": figures({
              assertions: { trajectory: 1 },
              inputTokens: 150,
              outputTokens: 50,
            }),
          },
          { cohorts: ["*", "region:eu"], planned: 3, executed: 2, skipped: 1, passAtK: "unknown" },
        ),
      }),
      evidenceOf("refund-eval-suite", {
        isolated: evidenceCase({
          "refund-agent": { visits: 2, replayed: 0, usd: 0.5, tokens: 9, assertions: { judge: 2 } },
        }),
      }),
    ],
    previous: [
      evidenceOf(
        "support-eval-suite",
        {
          e2e: evidenceCase(
            { "faq-agent": figures({ usd: 0.01 }) },
            { cohorts: ["*", "region:eu"] },
          ),
        },
        { source: "baseline", file: "eval-suites/baselines/support-eval-suite.baseline.json" },
      ),
    ],
  },
  { mode: "all" },
);

describe("eval coverage: the lines of the table", () => {
  const lines = coverageLinesOf(report);

  it("one line per node: blind or covered, its state in words, the four dimensions apart", () => {
    expect(lines).toContain(
      "covered  · refund-agent  [verified] · declared 2/0/1/0 (approved/draft/stale/retired) · live 2 · asserted 1 cases · replayed 0 · runs 2/2 · $0.5000 · p95 —",
    );
    expect(lines.find((one) => one.includes("triage-router"))).toContain(
      "blind    · triage-router  [replay only]",
    );
    expect(lines.find((one) => one.includes("faq-agent"))).toContain("[verified]");
    expect(lines.find((one) => one.includes("notify-action"))).toContain("[declared, not run]");
  });

  it("lists each branch nothing resolves, each note, and the summary last", () => {
    expect(lines.filter((one) => one.startsWith("unresolved branch"))).toEqual([
      "unresolved branch  triage-router → faq-agent — no approved case expects this route; no approved run took it",
      "unresolved branch  triage-router → refund-agent — no approved case expects this route; no approved run took it",
    ]);
    expect(lines.some((one) => one.startsWith("note: 1 unsigned cases count"))).toBe(true);
    expect(lines.at(-1)).toBe(
      "2 of 4 nodes verified · 2 blind (0 live without an assertion, 1 replay only, 1 not run, 0 undeclared) · 2 of 2 branches unresolved",
    );
  });

  it("writes a time and a share, or a dash where nothing measured them", () => {
    expect(ms(120)).toBe("120 ms");
    expect(ms(null)).toBe("—");
    expect(rateText(0.3333)).toBe("33.3%");
    expect(rateText(null)).toBe("—");
  });
});

describe("eval coverage: the page", () => {
  const page = coveragePageOf(report);

  it("is one self-contained document that allows only its own style and script", () => {
    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page).toContain("Content-Security-Policy");
    expect(page).toContain("default-src &#39;none&#39;");
    expect(page).not.toMatch(/<(img|link|iframe)\b|src=|href="http/u);
  });

  it("tells each node's state in words and the dimensions apart", () => {
    expect(page).toContain("<h1>Node-by-node coverage</h1>");
    for (const word of ["verified", "replay only", "declared, not run"])
      expect(page).toContain(word);
    expect(page).toContain("2 approved (1 unsigned) · 0 draft · 1 stale · 0 retired");
    expect(page).toContain("1 approved · 0 draft · 1 stale · 0 retired");
    expect(page).toContain("2 visits");
    expect(page).toContain("<td>9</td>");
    expect(page).toContain("150 in / 50 out");
    expect(page).toContain("tools 0 · retrieval 0 · judge 2");
  });

  it("lists cohorts with their delta, branches with why, suites with their evidence, notes and what each figure counts", () => {
    expect(page).toContain("region:eu");
    expect(page).toContain("no approved case expects this route; no approved run took it");
    expect(page).toContain("run-artifact runs/support-eval-suite.json");
    expect(page).toContain("2 drafts · 1 unresolved");
    expect(page).toContain("unsigned cases count");
    expect(page).toContain("What each figure counts");
    expect(page).toContain("pass@k unknown 1; stability incomplete");
    expect(page).toContain("(1 skipped)");
  });

  it("escapes every name it shows", () => {
    const evil = coveragePageOf(
      coverageOf(
        {
          workflows: [
            {
              name: "w",
              children: [],
              nodes: [{ name: "<script>alert(1)</script>", kind: "agent", routes: [] }],
            },
          ],
          suites: [],
          evidence: [],
        },
        { mode: "all" },
      ),
    );
    expect(evil).not.toContain("<script>alert(1)</script>");
    expect(evil).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("says when a selection holds no node, and leaves out the sections with nothing to show", () => {
    const empty = coveragePageOf(
      coverageOf(
        { workflows: GRAPH, suites: [], evidence: [] },
        { mode: "workflow", name: "none-workflow" },
      ),
    );
    expect(empty).toContain("No node in this selection.");
    expect(empty).not.toContain('id="branches"');
    expect(empty).not.toContain('id="slices"');
    expect(empty).not.toContain('id="notes"');
  });

  it("links back to the runs when the UI serves it", () => {
    expect(coveragePageOf(report, { href: "/?token=t", label: "← All runs" })).toContain(
      '<a href="/?token=t">← All runs</a>',
    );
    expect(page).not.toContain("← All runs");
  });
});

describe("eval ui: the coverage section", () => {
  it("shows the counts and the way to the page", () => {
    const html = JSON.stringify(coverageSectionOf({ kind: "report", report }, "/coverage?token=t"));
    expect(html).toContain("/coverage?token=t");
    expect(html).toContain("The coverage of every node");
    expect(html).toContain("2 of 2");
  });

  it("says why there is none instead of leaving it out", () => {
    const html = JSON.stringify(
      coverageSectionOf({ kind: "problem", problem: "no application found" }, "/x"),
    );
    expect(html).toContain("Node coverage is not shown: no application found");
  });
});
