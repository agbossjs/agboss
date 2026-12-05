/**
 * #888 — `agboss eval ui` serves a run's timeline on its own page, read from the artifact by request: a report page that has to
 * leave timelines out links to them, and a run of any size has each one a click away.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderEvalReportPage, TimelineDetail } from "../../src/eval/html/report-page.js";
import { respondTo, type EvalUiRequest } from "../../src/eval/ui/ui-routes.js";
import { TRACED_ARTIFACT } from "../eval-html/traced-artifacts.js";

const FOLDER = mkdtempSync(join(tmpdir(), "agboss-eval-ui-888-"));
writeFileSync(join(FOLDER, "traced.json"), JSON.stringify(TRACED_ARTIFACT));
const TOKEN = "0123456789abcdef0123456789abcdef";
const SETTINGS = {
  folder: FOLDER,
  token: TOKEN,
  port: 4317,
  labelsFolder: join(FOLDER, "labels"),
  tags: undefined,
  labeler: "anna",
  drafts: { kind: "off", reason: "no application here" },
} as const;
const get = (url: string, request: Partial<EvalUiRequest> = {}) =>
  respondTo({ method: "GET", url, host: "127.0.0.1:4317", ...request }, SETTINGS);

describe("#888: a run's timeline on its own page", () => {
  const first = TRACED_ARTIFACT.cases[0];
  const run = first?.runResults.find((each) => each.trace !== undefined);

  it("is served for a case and a run that have one, behind the token", async () => {
    const at = `/runs/traced.json/timeline/0/${String(run?.run)}`;
    const answer = await get(`${at}?token=${TOKEN}`);
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("Timeline ·");
    expect(answer.body).toContain(`${first?.name ?? ""} · run ${String(run?.run)}`);
    expect(answer.body).toContain(`href="/runs/traced.json?token=${TOKEN}"`);
    expect((await get(at)).status).toBe(403);
    expect((await get(`${at}?token=nope`)).status).toBe(403);
  });

  it("a case, a run or a file that is not there is 404, and a host that is not ours is 403", async () => {
    expect((await get(`/runs/traced.json/timeline/99/1?token=${TOKEN}`)).status).toBe(404);
    expect((await get(`/runs/traced.json/timeline/0/99?token=${TOKEN}`)).status).toBe(404);
    expect((await get(`/runs/nope.json/timeline/0/1?token=${TOKEN}`)).status).toBe(404);
    const stranger = await get(`/runs/traced.json/timeline/0/1?token=${TOKEN}`, {
      host: "evil.example:4317",
    });
    expect(stranger.status).toBe(403);
  });

  it("a report page that leaves timelines out links to each; a file's page, with no server, only says so", () => {
    const left = renderEvalReportPage(TRACED_ARTIFACT, {
      timelines: TimelineDetail.None,
      timelineHrefOf: (caseIndex, runNumber) => `/t/${String(caseIndex)}/${String(runNumber)}`,
    });
    expect(left).toContain("open it on its own");
    expect(left).toContain('href="/t/0/1"');
    expect(left).not.toContain("Timeline ·");
    const file = renderEvalReportPage(TRACED_ARTIFACT, { timelines: TimelineDetail.None });
    expect(file).toContain("Timeline left out to keep the page under its size bound");
    expect(file).not.toContain("open it on its own");
  });
});
