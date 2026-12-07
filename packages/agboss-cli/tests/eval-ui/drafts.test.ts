/**
 * #870 (decision 100) — "save as draft" in `agboss eval ui`: a run of the report written into the suite's
 * `<suite>.eval-drafts.json` beside its file — whole, only while that file is the page's (its ETag), never over
 * a draft of the same name — behind the token in the form, the Origin and the Host. A draft is made from the
 * report alone (no execution history) and is never a case: it gates nothing and says it still needs an input.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CheckStatus, type EvalRunResult, EvalCheckKind } from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import type { CommandContext } from "../../src/cli/context.js";
import { draftSourceOf, etagOf, type DraftSource } from "../../src/eval/ui/draft-case.js";
import { respondTo, type EvalUiRequest, type EvalUiSettings } from "../../src/eval/ui/ui-routes.js";
import { artifactOf, caseOf } from "../eval-html/artifacts.js";

/** The framework's package: the fixtures' project, read only. */
const PACKAGE = new URL("../../../agboss/", import.meta.url).pathname;
const APPLICATION = "tests/infrastructure/sqlite/fixtures/history.application.ts";
const SUITE_DIR = "tests/infrastructure/sqlite/fixtures/eval-suites";
const DRAFTS_FILE = `${SUITE_DIR}/refunds-eval-suite.eval-drafts.json`;
const TOKEN = "0123456789abcdef0123456789abcdef";
const FOLDER = mkdtempSync(join(tmpdir(), "agboss-eval-drafts-"));

afterAll(() => {
  rmSync(FOLDER, { recursive: true, force: true });
});

const ranRun = (run: number): EvalRunResult => ({
  run,
  threadId: "thread-1",
  executionId: `e${String(run)}`,
  finish: "desk-workflow-finish",
  passed: true,
  checks: [{ check: "trajectory", kind: EvalCheckKind.Tools, status: CheckStatus.Passed }],
  executionUsd: usd(0.01),
  judgeUsd: usd(0),
  totalUsd: usd(0.01),
});

const ARTIFACT = artifactOf([caseOf("refund-order-7", [ranRun(1), ranRun(2)])], 2);

/** A copy of the fixtures' project — beside the suite's file the drafts are written — and a run of its suite. */
function projectOf(): string {
  const root = mkdtempSync(join(FOLDER, "project-"));
  for (const folder of ["tests/infrastructure/sqlite/fixtures", "tests/flow/fixtures"])
    cpSync(join(PACKAGE, folder), join(root, folder), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "run.json"), JSON.stringify(ARTIFACT));
  return root;
}

const settingsOf = (root: string, drafts?: DraftSource): EvalUiSettings => ({
  folder: root,
  token: TOKEN,
  port: 4317,
  labelsFolder: join(root, "eval", "labels"),
  tags: undefined,
  labeler: "anna",
  drafts: drafts ?? { kind: "on", root, application: APPLICATION },
});

const send = (settings: EvalUiSettings, request: Partial<EvalUiRequest>) =>
  respondTo({ method: "GET", url: "/", host: "127.0.0.1:4317", ...request }, settings);

const pageOf = async (settings: EvalUiSettings, query = ""): Promise<string> =>
  (await send(settings, { url: `/runs/run.json?token=${TOKEN}${query}` })).body;

const draftsOf = (root: string): string | undefined =>
  existsSync(join(root, DRAFTS_FILE)) ? readFileSync(join(root, DRAFTS_FILE), "utf8") : undefined;

const post = (settings: EvalUiSettings, fields: Readonly<Record<string, string>>, extra = {}) =>
  send(settings, {
    method: "POST",
    url: "/runs/run.json/drafts",
    origin: "http://127.0.0.1:4317",
    body: new URLSearchParams(fields).toString(),
    ...extra,
  });

const formOf = (root: string, fields: Readonly<Record<string, string>> = {}) => ({
  token: TOKEN,
  run: "refund-order-7#1",
  etag: etagOf(draftsOf(root) ?? ""),
  name: "refund-from-run-1",
  ...fields,
});

describe("a run's page offers to save it as a draft", () => {
  it("a form per run: the token, the run, the drafts file's ETag, a name — and the word that a draft gates nothing", async () => {
    const root = projectOf();

    const page = await pageOf(settingsOf(root));

    expect(page).toContain(
      '<form method="post" action="/runs/run.json/drafts" class="label-form draft">',
    );
    expect(page).toContain(`<input type="hidden" name="etag" value="${etagOf("")}">`);
    expect(page).toContain(
      `as a draft of refunds-eval-suite (${DRAFTS_FILE}; a draft gates nothing), named`,
    );
    expect(page).toContain("Save as draft");
    expect(page).not.toContain("golden");
    expect(page.match(/class="label-form draft"/gu)).toHaveLength(2);
  });

  it("no application: the page says why instead of a button; a POST is refused", async () => {
    const root = projectOf();
    const settings = settingsOf(root, { kind: "off", reason: "no application here" });

    expect(await pageOf(settings)).toContain(
      '<p class="muted draft">Save as draft: no application here</p>',
    );
    const answer = await post(settings, formOf(root));
    expect(answer.status).toBe(409);
    expect(draftsOf(root)).toBeUndefined();
  });
});

describe("a draft saved from a run", () => {
  it("goes into <suite>.eval-drafts.json beside the suite — a draft with no input, never a case — then back to the run with a notice", async () => {
    const root = projectOf();
    const settings = settingsOf(root);

    const answer = await post(settings, formOf(root));

    expect(answer.status).toBe(303);
    expect(answer.headers.Location).toBe(
      `/runs/run.json?token=${TOKEN}&saved=refund-from-run-1#case-1-run-1`,
    );
    expect(JSON.parse(draftsOf(root) ?? "{}")).toMatchObject({
      kind: "agboss.eval-drafts",
      suite: "refunds-eval-suite",
      drafts: [{ name: "refund-from-run-1", source: "run", needs: ["input"] }],
    });
    expect(await pageOf(settings, "&saved=refund-from-run-1")).toContain(
      "Saved as the draft &quot;refund-from-run-1&quot; of refunds-eval-suite (it gates nothing).",
    );
  });

  it("a second draft is added to the file, a draft of that name already: 409, the file as it was", async () => {
    const root = projectOf();
    const settings = settingsOf(root);
    expect((await post(settings, formOf(root))).status).toBe(303);
    const after = draftsOf(root);

    const added = await post(
      settings,
      formOf(root, { name: "refund-from-run-2", run: "refund-order-7#2" }),
    );
    expect(added.status).toBe(303);
    expect(JSON.parse(draftsOf(root) ?? "{}")).toMatchObject({
      drafts: [{ name: "refund-from-run-1" }, { name: "refund-from-run-2" }],
    });

    writeFileSync(join(root, DRAFTS_FILE), after ?? "");
    const same = await post(settings, formOf(root));
    expect(same.status).toBe(409);
    expect(same.body).toContain('already have a draft named "refund-from-run-1"');
    expect(draftsOf(root)).toBe(after);
  });

  it("the file changed since the page was made: 409 — reload", async () => {
    const root = projectOf();
    const settings = settingsOf(root);
    const form = formOf(root);
    expect((await post(settings, form)).status).toBe(303);
    const after = draftsOf(root);

    const again = await post(settings, { ...form, name: "other" });

    expect(again.status).toBe(409);
    expect(again.body).toContain(`${DRAFTS_FILE} changed since this page was made`);
    expect(draftsOf(root)).toBe(after);
  });

  it("a file that is no drafts file is never overwritten", async () => {
    const root = projectOf();
    writeFileSync(join(root, DRAFTS_FILE), '{"hello":1}');

    const answer = await post(settingsOf(root), formOf(root));

    expect(answer.status).toBe(409);
    expect(answer.body).toContain("is not an agboss.eval-drafts file");
    expect(draftsOf(root)).toBe('{"hello":1}');
  });

  it.each([
    [
      "a run the report does not have: 400",
      { run: "refund-order-7#9" },
      400,
      "a run of this report",
    ],
    ["no name: 400", { name: " " }, 400, "the form needs a name"],
  ])("%s, nothing written", async (_what, change, status, message) => {
    const root = projectOf();

    const answer = await post(settingsOf(root), formOf(root, change));

    expect(answer.status).toBe(status);
    expect(answer.body).toContain(message);
    expect(draftsOf(root)).toBeUndefined();
  });

  it("no token in the form, or another origin: 403, nothing written", async () => {
    const root = projectOf();
    const { token, ...withoutToken } = formOf(root);

    expect(
      (await post(settingsOf(root), withoutToken, { url: `/runs/run.json/drafts?token=${token}` }))
        .status,
    ).toBe(403);
    expect(
      (await post(settingsOf(root), formOf(root), { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect(draftsOf(root)).toBeUndefined();
  });
});

const contextIn = (cwd: string, values: CommandContext["values"]): CommandContext => ({
  command: "eval ui",
  values,
  positionals: [],
  json: false,
  io: { stdout: process.stdout, stderr: process.stderr, env: {}, cwd, registerTypeScript: false },
  say: () => undefined,
  warn: () => undefined,
});

describe("where eval ui saves drafts", () => {
  it("an application is known: on, with no history opened; none: off, and why", () => {
    expect(draftSourceOf(contextIn(PACKAGE, { application: APPLICATION }), APPLICATION)).toEqual({
      kind: "on",
      root: PACKAGE,
      application: APPLICATION,
    });
    expect(draftSourceOf(contextIn(FOLDER, {}), undefined)).toMatchObject({
      kind: "off",
      reason: expect.stringContaining("no application here") as unknown,
    });
  });
});
