/**
 * #726 AC3: a failed gate tells its channel — on GitHub one issue per gate and suite, opened on the first failure and
 * commented on while it is open; Slack and Telegram one message per failure. An inconclusive run (exit 8) is never told,
 * and a channel that cannot be reached is a warning: the gate's own verdict stands.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext, CommandOutcome } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { notified, sendNotice } from "../../src/cli/gate-notify.js";
import {
  labelOf,
  markerOf,
  noticeOf,
  noticeText,
  type GateNotice,
} from "../../src/cli/gate-notify-text.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { agboss, envelope } from "./agboss.js";

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

/** GitHub's issues API in memory: the open issues by label, issue creates and comments recorded. */
function github(open: { number: number; body: string | null }[] = [], status = 200) {
  const sent: Sent[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const call: Sent = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}),
    };
    sent.push(call);
    if (status !== 200) return new Response("", { status });
    if (call.method === "GET") {
      const page = Number(new URL(call.url).searchParams.get("page"));
      return Response.json(page === 1 ? open : []);
    }
    return Response.json({ number: 99 }, { status: 201 });
  }) as typeof fetch;
  return { sent, fetcher };
}

const ENV = { GITHUB_TOKEN: "t0k", GITHUB_REPOSITORY: "acme/desk" };

const notice = (over: Partial<GateNotice> = {}): GateNotice => ({
  trigger: "schedule",
  failedStage: "eval",
  exitCode: 5,
  code: "eval.regressed",
  message: "steady-eval-suite: 1 case regressed",
  subjects: ["steady-eval-suite"],
  ...over,
});

describe("#726 AC3: GitHub, one issue per gate and suite", () => {
  it("opens one drift issue on the first failure, labelled and marked", async () => {
    const { sent, fetcher } = github();

    const said = await sendNotice(notice(), { channel: "github" }, ENV, fetcher);

    expect(said).toEqual({
      channel: "github",
      opened: ["steady-eval-suite"],
      commented: [],
      messages: 0,
    });
    expect(sent.map((one) => `${one.method} ${one.url}`)).toEqual([
      "GET https://api.github.com/repos/acme/desk/issues?state=open&labels=agboss%3Adrift&per_page=100&page=1",
      "POST https://api.github.com/repos/acme/desk/issues",
    ]);
    expect(sent[0]?.headers.authorization).toBe("Bearer t0k");
    expect(sent[1]?.body).toEqual({
      title: "agboss schedule gate failed: steady-eval-suite",
      body: `${noticeText(notice(), "steady-eval-suite")}\n\n<!-- agboss-drift:schedule:steady-eval-suite -->`,
      labels: ["agboss:drift"],
    });
  });

  it("comments on the open issue of a repeated failure, and opens one for a suite that has none", async () => {
    const { sent, fetcher } = github([
      { number: 5, body: null },
      { number: 7, body: `old\n\n${markerOf("schedule", "steady-eval-suite")}` },
    ]);

    const said = await sendNotice(
      notice({ subjects: ["second-eval-suite", "steady-eval-suite"] }),
      { channel: "github", dedupeBy: "gate-and-suite" },
      { ...ENV, GITHUB_API_URL: "https://ghe.acme/api/v3" },
      fetcher,
    );

    expect(said).toMatchObject({ opened: ["second-eval-suite"], commented: ["steady-eval-suite"] });
    expect(sent.map((one) => `${one.method} ${one.url}`)).toEqual([
      "GET https://ghe.acme/api/v3/repos/acme/desk/issues?state=open&labels=agboss%3Adrift&per_page=100&page=1",
      "POST https://ghe.acme/api/v3/repos/acme/desk/issues",
      "POST https://ghe.acme/api/v3/repos/acme/desk/issues/7/comments",
    ]);
    expect((sent[2]?.body as { body: string }).body).toContain(
      "<!-- agboss-drift:schedule:steady-eval-suite -->",
    );
  });

  it("reads every page of open issues", async () => {
    const full = Array.from({ length: 100 }, (_, at) => ({ number: at + 1, body: "x" }));
    const sent: string[] = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      sent.push(
        `${init?.method ?? "GET"} ${new URL(String(input)).searchParams.get("page") ?? ""}`,
      );
      const page = Number(new URL(String(input)).searchParams.get("page"));
      if (init?.method === "POST") return Response.json({});
      return Response.json(
        page <= 2 ? full : [{ number: 1000, body: markerOf("protected", "gate") }],
      );
    }) as typeof fetch;

    const said = await sendNotice(
      notice({ trigger: "protected", subjects: ["gate"] }),
      { channel: "github" },
      ENV,
      fetcher,
    );

    expect(sent).toEqual(["GET 1", "GET 2", "GET 3", "POST "]);
    expect(said.commented).toEqual(["gate"]);
  });

  it("stops after ten pages", async () => {
    let pages = 0;
    const fetcher = (async (_input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({});
      pages += 1;
      return Response.json(Array.from({ length: 100 }, () => ({ number: 1, body: "" })));
    }) as typeof fetch;

    await sendNotice(notice(), { channel: "github" }, ENV, fetcher);

    expect(pages).toBe(10);
  });

  it("dedupeBy: none opens one issue per failure, searching nothing", async () => {
    const { sent, fetcher } = github([
      { number: 7, body: markerOf("schedule", "steady-eval-suite") },
    ]);

    await sendNotice(notice(), { channel: "github", dedupeBy: "none" }, ENV, fetcher);

    expect(sent.map((one) => one.method)).toEqual(["POST"]);
  });

  it("a gate that is not a schedule is a gate failure, not a drift", () => {
    expect(labelOf("pull-request")).toBe("agboss:gate");
    expect(labelOf("schedule")).toBe("agboss:drift");
    expect(markerOf("model-switch", "eval")).toBe("<!-- agboss-gate:model-switch:eval -->");
  });

  it.each([
    ["no token", { GITHUB_REPOSITORY: "a/b" }],
    ["no repository", { GITHUB_TOKEN: "t" }],
  ])("%s: not sent", async (_name, env) => {
    await expect(
      sendNotice(notice(), { channel: "github" }, env, github().fetcher),
    ).rejects.toThrow("the github channel needs GITHUB_TOKEN and GITHUB_REPOSITORY");
  });

  it("an API that refuses is a failure of the notification", async () => {
    await expect(
      sendNotice(notice(), { channel: "github" }, ENV, github([], 403).fetcher),
    ).rejects.toThrow("GitHub's issue search answered HTTP 403");
    const creates = (async (_input: string | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response("", { status: 422 })
        : Response.json([])) as typeof fetch;
    await expect(sendNotice(notice(), { channel: "github" }, ENV, creates)).rejects.toThrow(
      "GitHub's issue create answered HTTP 422",
    );
    const comments = (async (_input: string | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response("", { status: 500 })
        : Response.json([
            { number: 7, body: markerOf("schedule", "steady-eval-suite") },
          ])) as typeof fetch;
    await expect(sendNotice(notice(), { channel: "github" }, ENV, comments)).rejects.toThrow(
      "GitHub's issue comment answered HTTP 500",
    );
  });
});

describe("Slack and Telegram: one message per failure", () => {
  it("posts the notice to the Slack webhook", async () => {
    const { sent, fetcher } = github();

    const said = await sendNotice(
      notice({ subjects: ["a", "b"] }),
      { channel: "slack" },
      { AGBOSS_NOTIFY_SLACK_WEBHOOK: "https://hooks.slack.test/x" },
      fetcher,
    );

    expect(said).toEqual({ channel: "slack", opened: [], commented: [], messages: 1 });
    expect(sent).toEqual([
      {
        method: "POST",
        url: "https://hooks.slack.test/x",
        headers: { "content-type": "application/json" },
        body: { text: noticeText(notice({ subjects: ["a", "b"] }), "a, b") },
      },
    ]);
  });

  it("posts the notice through the Telegram bot", async () => {
    const { sent, fetcher } = github();

    await sendNotice(
      notice(),
      { channel: "telegram" },
      { AGBOSS_NOTIFY_TELEGRAM_TOKEN: "123:abc", AGBOSS_NOTIFY_TELEGRAM_CHAT: "-100" },
      fetcher,
    );

    expect(sent[0]?.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.headers).toEqual({ "content-type": "application/json" });
    expect(sent[0]?.body).toEqual({
      chat_id: "-100",
      text: noticeText(notice(), "steady-eval-suite"),
    });
  });

  it.each([
    ["slack", {}, "AGBOSS_NOTIFY_SLACK_WEBHOOK"],
    ["telegram", { AGBOSS_NOTIFY_TELEGRAM_TOKEN: "t" }, "AGBOSS_NOTIFY_TELEGRAM_CHAT"],
    ["telegram", { AGBOSS_NOTIFY_TELEGRAM_CHAT: "c" }, "AGBOSS_NOTIFY_TELEGRAM_TOKEN"],
  ] as const)("%s without its credentials: not sent", async (channel, env, named) => {
    await expect(sendNotice(notice(), { channel }, env, github().fetcher)).rejects.toThrow(named);
  });

  it("a webhook that refuses is a failure of the notification", async () => {
    await expect(
      sendNotice(
        notice(),
        { channel: "slack" },
        { AGBOSS_NOTIFY_SLACK_WEBHOOK: "https://h" },
        github([], 404).fetcher,
      ),
    ).rejects.toThrow("Slack's webhook answered HTTP 404");
    await expect(
      sendNotice(
        notice(),
        { channel: "telegram" },
        { AGBOSS_NOTIFY_TELEGRAM_TOKEN: "t", AGBOSS_NOTIFY_TELEGRAM_CHAT: "c" },
        github([], 401).fetcher,
      ),
    ).rejects.toThrow("Telegram's bot API answered HTTP 401");
  });
});

describe("what a failure is told as", () => {
  const failed = (kind: CliError["kind"], result: object): CommandOutcome => ({
    result,
    failure: new CliError(kind, "eval.regressed", "said"),
  });

  it("a passed run and an inconclusive one (exit 8) are told nothing", () => {
    expect(noticeOf("schedule", { result: {} }, {})).toBeUndefined();
    expect(noticeOf("schedule", failed("eval-blocked", {}), {})).toBeUndefined();
  });

  it("the suites that drifted or regressed in a switch are the subjects; else the stage that failed", () => {
    expect(
      noticeOf(
        "schedule",
        failed("quality", {
          failedStage: "eval",
          drift: [{ suite: "z-suite" }, { suite: "a-suite" }],
        }),
        {},
      ),
    ).toEqual({
      trigger: "schedule",
      failedStage: "eval",
      exitCode: 5,
      code: "eval.regressed",
      message: "said",
      subjects: ["a-suite", "z-suite"],
    });
    const switched = {
      failedStage: "eval",
      modelSwitch: {
        matrix: {
          comparisons: [
            { suite: "kept-suite", comparison: { regressed: [] } },
            { suite: "lost-suite", comparison: { regressed: ["c1"] } },
          ],
        },
      },
    };
    expect(noticeOf("model-switch", failed("quality", switched), {})?.subjects).toEqual([
      "lost-suite",
    ]);
    expect(noticeOf("pull-request", failed("gate", {}), {})).toMatchObject({
      failedStage: "gate",
      exitCode: 7,
      subjects: ["gate"],
    });
    expect(
      noticeOf("pull-request", failed("gate", { failedStage: "tests" }), {})?.subjects,
    ).toEqual(["tests"]);
  });

  it("links the CI run when CI says which one", () => {
    const env = {
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "acme/desk",
      GITHUB_RUN_ID: "42",
    };

    expect(noticeOf("schedule", failed("gate", {}), env)?.runUrl).toBe(
      "https://github.com/acme/desk/actions/runs/42",
    );
    for (const missing of ["GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID"])
      expect(
        noticeOf("schedule", failed("gate", {}), { ...env, [missing]: undefined })?.runUrl,
      ).toBeUndefined();
    expect(noticeText({ ...notice(), runUrl: "https://r" }, "s")).toBe(
      "agboss gate run schedule failed at eval (exit 5, eval.regressed) — s\n\nsteady-eval-suite: 1 case regressed\n\nhttps://r",
    );
  });
});

describe("notified: the outcome of gate run", () => {
  const context = (fetcher: typeof fetch, env: NodeJS.ProcessEnv = ENV): CommandContext =>
    asFixture<CommandContext>({ io: { cwd: "/", env: {}, trustedEnv: env, fetch: fetcher } });
  const policy = (notify?: GatesPolicy["gates"]): GatesPolicy => ({ gates: notify });
  const failing: CommandOutcome = {
    result: { failedStage: "gate" },
    warnings: ["before"],
    failure: new CliError("gate", "gate.failed", "1 problem"),
  };

  it("a gate with no notify line, or a run that passed, is left as it is", async () => {
    const { sent, fetcher } = github();

    expect(await notified(context(fetcher), "schedule", policy({ schedule: {} }), failing)).toBe(
      failing,
    );
    const passed: CommandOutcome = { result: {} };
    expect(
      await notified(
        context(fetcher),
        "schedule",
        policy({ schedule: { notify: { channel: "github" } } }),
        passed,
      ),
    ).toBe(passed);
    expect(sent).toEqual([]);
  });

  it("under --pr the pull request's own policy tells nobody, and a warning says so", async () => {
    const { sent, fetcher } = github();

    const outcome = await notified(
      context(fetcher),
      "schedule",
      policy({ schedule: { notify: { channel: "github" } } }),
      failing,
      true,
    );

    expect(sent).toEqual([]);
    expect(outcome.failure).toBe(failing.failure);
    expect(outcome.result).toBe(failing.result);
    expect(outcome.warnings).toEqual([
      "before",
      "notify (github): not sent under --pr — the policy read is the pull request's own, which names no channel the gate trusts",
    ]);
    expect(
      (
        await notified(
          context(fetcher),
          "schedule",
          policy({ schedule: { notify: { channel: "slack" } } }),
          { ...failing, warnings: undefined },
          true,
        )
      ).warnings,
    ).toHaveLength(1);
  });

  it("says what it sent in result.notified, the failure and its exit code unchanged", async () => {
    const { fetcher } = github();

    const outcome = await notified(
      context(fetcher),
      "schedule",
      policy({ schedule: { notify: { channel: "github" } } }),
      failing,
    );

    expect(outcome.failure).toBe(failing.failure);
    expect(outcome.result).toEqual({
      failedStage: "gate",
      notified: { channel: "github", opened: ["gate"], commented: [], messages: 0 },
    });
  });

  it("a channel that cannot be reached is a warning, never a pass and never another exit code", async () => {
    const outcome = await notified(
      context(github([], 503).fetcher),
      "schedule",
      policy({ schedule: { notify: { channel: "github" } } }),
      failing,
    );

    expect(outcome.failure).toBe(failing.failure);
    expect(outcome.warnings).toEqual([
      "before",
      "notify (github): not sent — NotifyError: GitHub's issue search answered HTTP 503",
    ]);
    const thrown = await notified(
      context(() => Promise.reject(new TypeError("down"))),
      "schedule",
      policy({ schedule: { notify: { channel: "slack" } } }),
      { ...failing, warnings: undefined },
    );
    expect(thrown.warnings).toEqual([
      "notify (slack): not sent — NotifyError: the slack channel needs AGBOSS_NOTIFY_SLACK_WEBHOOK in the process's environment",
    ]);
    const rejected = await notified(
      context(() => Promise.reject(new TypeError("fetch failed")), {
        AGBOSS_NOTIFY_SLACK_WEBHOOK: "https://h",
      }),
      "schedule",
      policy({ schedule: { notify: { channel: "slack" } } }),
      failing,
    );
    expect(rejected.warnings).toEqual([
      "before",
      "notify (slack): not sent — TypeError: fetch failed",
    ]);
  });

  it("gate run schedule tells GitHub of a failed gate check, end to end", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-gate-notify-"));
    writeFileSync(
      join(cwd, "gates.yaml"),
      "gates:\n  schedule:\n    maxSpendPerPeriod: { maxTokens: 10, window: 1d }\n    notify: { channel: github }\n",
    );
    const { sent, fetcher } = github();
    const application = new URL(
      "../fixtures/cli/gate-eval/gate-eval.application.ts",
      import.meta.url,
    ).pathname;

    const call = await agboss(
      ["gate", "run", "schedule", "--application", application, "--json"],
      cwd,
      { ...ENV, GITHUB_RUN_ID: "42", GITHUB_SERVER_URL: "https://github.com" },
      false,
      { fetch: fetcher },
    );

    expect(call.code).toBe(7);
    expect((envelope(call).result as { notified: object }).notified).toEqual({
      channel: "github",
      opened: ["gate"],
      commented: [],
      messages: 0,
    });
    const created = sent.find((one) => one.method === "POST")?.body as {
      body: string;
      labels: string[];
    };
    expect(created.labels).toEqual(["agboss:drift"]);
    expect(created.body).toContain(
      "agboss gate run schedule failed at gate (exit 7, gate.failed) — gate",
    );
    expect(created.body).toContain("https://github.com/acme/desk/actions/runs/42");
  });
});
