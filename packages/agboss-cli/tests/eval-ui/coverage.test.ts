/** #867: `agboss eval ui` serves the node-by-node coverage beside the runs. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { coverageOf } from "../../src/eval/node-coverage/build.js";
import { respondTo, type EvalUiRequest } from "../../src/eval/ui/ui-routes.js";
import type { CoverageSummary } from "../../src/eval/ui/coverage-section.js";
import {
  approved,
  evidenceCase,
  evidenceOf,
  figures,
  GRAPH,
  workflowSuite,
} from "../eval-coverage/fixtures.js";

const FOLDER = mkdtempSync(join(tmpdir(), "agboss-eval-ui-coverage-"));
afterAll(() => {
  rmSync(FOLDER, { recursive: true, force: true });
});

const TOKEN = "0123456789abcdef0123456789abcdef";
const base = {
  folder: FOLDER,
  token: TOKEN,
  port: 4317,
  labelsFolder: join(FOLDER, "labels"),
  tags: undefined,
  labeler: "anna",
  drafts: { kind: "off", reason: "no application here" },
} as const;

const report = coverageOf(
  {
    workflows: GRAPH,
    suites: [workflowSuite([approved("a")])],
    evidence: [
      evidenceOf("support-eval-suite", {
        a: evidenceCase({ "refund-agent": figures({ assertions: { trajectory: 1 } }) }),
      }),
    ],
  },
  { mode: "all" },
);

const get = (url: string, coverage?: CoverageSummary, request: Partial<EvalUiRequest> = {}) =>
  respondTo(
    { method: "GET", url, host: "127.0.0.1:4317", ...request },
    { ...base, ...(coverage === undefined ? {} : { coverage }) },
  );

describe("eval ui: the coverage page", () => {
  it("the index links to it and counts the nodes, with the token", async () => {
    const index = await get(`/?token=${TOKEN}`, { kind: "report", report });
    expect(index.status).toBe(200);
    expect(index.body).toContain(`href="/coverage?token=${TOKEN}"`);
    expect(index.body).toContain("The coverage of every node");
  });

  it("the page is the report's, with a way back to the runs", async () => {
    const page = await get(`/coverage?token=${TOKEN}`, { kind: "report", report });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<h1>Node-by-node coverage</h1>");
    expect(page.body).toContain(`<a href="/?token=${TOKEN}">← All runs</a>`);
  });

  it("needs the token, like every page", async () => {
    expect((await get("/coverage", { kind: "report", report })).status).toBe(403);
  });

  it("a project the server could not read is said on the index, and the page is not there", async () => {
    const problem: CoverageSummary = { kind: "problem", problem: "no application found" };
    expect((await get(`/?token=${TOKEN}`, problem)).body).toContain(
      "Node coverage is not shown: no application found",
    );
    expect((await get(`/coverage?token=${TOKEN}`, problem)).status).toBe(404);
  });

  it("a server started with no coverage shows no section and no page", async () => {
    expect((await get(`/?token=${TOKEN}`)).body).not.toContain("The coverage of every node");
    expect((await get(`/coverage?token=${TOKEN}`)).status).toBe(404);
  });
});
