/**
 * #1621 AC3 — `agboss executions fork --remote <url>`: reads the source execution (`GET /control/v1/executions/:id`) and its
 * thread's earlier executions (`GET /control/v1/executions?threadId=...&compact=false`) from a remote control plane and runs
 * the fork locally as a dry run (keeping `--application`, `--profile` and `--ephemeral`). Refuses `--live-effects` and
 * `--records` with `--remote`, skips the thread lookup when the source cannot be forked, revives record fields faithfully,
 * and fails closed on auth, tenant mismatch, missing or malformed records.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { recordOf } from "../../../agboss/src/testing/contracts/execution-history-data.js";
import { plainOf, sseServer, streamOf } from "../../../agboss/tests/models/streaming/sse-server.js";
import {
  fakeApp,
  serve,
  TOKENS,
  type FakeApp,
  type Served,
} from "../../../agboss/tests/http/control-plane/listener-fixture.js";
import { filed } from "../fixtures/cli/fork-desk.application.js";
import { agboss, envelope, fixture, type AgbossCall } from "./agboss.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-1621-fork-remote-"));
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 };
const ANSWER = "Forked remotely.";

let modelServer: Awaited<ReturnType<typeof sseServer>> | undefined;
let sourceRecord: ExecutionHistoryRecord;
let priorRecord: ExecutionHistoryRecord;
let control: FakeApp;
let served: Served | undefined;

const localAppArgs = ["--application", fixture("cli/fork-desk.application.ts"), "--json"] as const;

const callLocal = (argv: readonly string[]): Promise<AgbossCall> =>
  agboss([...argv, ...localAppArgs], CWD, {
    AGBOSS_SQLITE_TEST_PATH: join(CWD, "source.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "fork-remote-test-idempotency-0123456789",
    AGBOSS_FORK_TEST_PII: "fork-remote-test-pii-secret-0123456789",
    OPENROUTER_API_KEY: "key",
    OPENROUTER_BASE_URL: `${modelServer?.url ?? ""}/v1`,
  });

const callFork = (
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<AgbossCall> =>
  agboss(["executions", "fork", ...argv, ...localAppArgs], CWD, {
    AGBOSS_SQLITE_TEST_PATH: join(CWD, "empty-local.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "fork-remote-test-idempotency-0123456789",
    AGBOSS_FORK_TEST_PII: "fork-remote-test-pii-secret-0123456789",
    OPENROUTER_API_KEY: "key",
    OPENROUTER_BASE_URL: `${modelServer?.url ?? ""}/v1`,
    ...env,
  });

const errorOf = (one: AgbossCall) => ({
  exit: one.code,
  ...(envelope(one).error as { readonly code: string; readonly message: string }),
});

beforeAll(async () => {
  modelServer = await sseServer([streamOf([ANSWER], USAGE)], plainOf(ANSWER, USAGE));
  // produce a real recorded execution in source.db so its shape matches ForkDeskApplication
  const first = await callLocal([
    "run",
    "--start",
    "ticket-workflow-start",
    "--input",
    JSON.stringify({ note: "first turn" }),
  ]);
  expect(first.code, first.stderr + first.stdout).toBe(0);
  const firstResult = envelope(first).result as { executionId: string; thread: string };
  const gotPrior = await callLocal([
    "executions",
    "get",
    firstResult.executionId,
    "--tenant",
    "default",
  ]);
  expect(gotPrior.code, gotPrior.stderr + gotPrior.stdout).toBe(0);
  priorRecord = envelope(gotPrior).result as ExecutionHistoryRecord;

  const second = await callLocal([
    "run",
    "--start",
    "ticket-workflow-start",
    "--thread",
    firstResult.thread,
    "--input",
    JSON.stringify({ note: "second turn" }),
  ]);
  expect(second.code, second.stderr + second.stdout).toBe(0);
  const secondResult = envelope(second).result as { executionId: string };
  const gotSource = await callLocal([
    "executions",
    "get",
    secondResult.executionId,
    "--tenant",
    "default",
  ]);
  expect(gotSource.code, gotSource.stderr + gotSource.stdout).toBe(0);
  sourceRecord = {
    ...(envelope(gotSource).result as ExecutionHistoryRecord),
    feedback: [
      {
        recordedAt: "2026-01-01T00:00:00.000Z",
        score: 1,
        kind: "thumbs",
        tags: ["ok"],
      },
    ],
    anomalies: [{ code: "slow", markedAt: "2026-01-01T00:01:00.000Z" }],
  };

  control = fakeApp();
  served = await serve(control);
});

afterAll(async () => {
  await served?.stop();
  await modelServer?.close();
  rmSync(CWD, { recursive: true, force: true });
});

const originOf = (): string => {
  if (served === undefined) throw new Error("control plane not started");
  return served.origin;
};

const modelOf = () => {
  if (modelServer === undefined) throw new Error("model server not started");
  return modelServer;
};

describe("#1621 AC3: agboss executions fork --remote <url>", () => {
  it("fetches source and thread records from the control plane and runs the fork locally as a dry run", async () => {
    control.calls.length = 0;
    // include a duplicate of the source with a drifted timestamp and a foreign tenant row: both must be ignored
    const driftedSource = { ...sourceRecord, feedback: [] };
    const foreign = { ...priorRecord, executionId: "foreign-1", tenantId: "other" };
    control.outcomes.set("getExecution", sourceRecord);
    control.outcomes.set("threadHistory", [priorRecord, driftedSource, foreign]);
    const beforeFiled = filed.length;
    const asked = modelOf().requests.length;

    const one = await callFork(
      [
        sourceRecord.executionId,
        "--from-step",
        "file-ticket-action",
        "--tenant",
        "default",
        "--prompt",
        "writer-agent=Answer briefly.",
        "--mock-action",
        'file-ticket-action={"number":"T-9"}',
        "--remote",
        originOf(),
      ],
      { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
    );

    expect(one.code, one.stderr + one.stdout).toBe(0);
    const result = envelope(one).result as {
      executionId: string;
      status: string;
      output?: { text: string };
      fork: Record<string, unknown>;
    };
    expect(result).toMatchObject({
      status: "finished",
      output: { text: ANSWER },
      fork: {
        sourceExecutionId: sourceRecord.executionId,
        sourceKind: "exported-record",
        isVouched: false,
        hasThreadMemory: true,
        appliedOverrides: { prompts: ["writer-agent"], mocks: ["actions.file-ticket-action"] },
      },
    });
    expect(result.executionId).not.toBe(sourceRecord.executionId);
    expect(filed).toHaveLength(beforeFiled);
    expect(
      JSON.stringify(
        modelOf()
          .requests.slice(asked)
          .map((r) => r.body),
      ),
    ).toContain("Answer briefly.");
    expect(control.calls).toEqual([
      { method: "getExecution", args: [sourceRecord.executionId, { tenantId: "default" }] },
      {
        method: "history.findAllByTenantIdAndThreadId",
        args: ["default", sourceRecord.threadId],
      },
    ]);
  });

  it("works when AGBOSS_REMOTE_URL is set in trusted env and allows --ephemeral", async () => {
    control.calls.length = 0;
    control.outcomes.set("getExecution", sourceRecord);
    control.outcomes.set("threadHistory", []);

    const one = await callFork(
      [sourceRecord.executionId, "--from-step", "writer-agent", "--ephemeral"],
      { AGBOSS_REMOTE_URL: originOf(), AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
    );

    expect(one.code, one.stderr + one.stdout).toBe(0);
    expect(control.calls[0]?.method).toBe("getExecution");
  });

  it("refuses --live-effects and --records with --remote before making any request", async () => {
    control.calls.length = 0;
    const live = await callFork(
      [
        sourceRecord.executionId,
        "--from-step",
        "writer-agent",
        "--live-effects",
        "--remote",
        originOf(),
      ],
      { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
    );
    const both = await callFork(
      [
        sourceRecord.executionId,
        "--from-step",
        "writer-agent",
        "--records",
        "x.jsonl",
        "--remote",
        originOf(),
      ],
      { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
    );

    expect(errorOf(live)).toMatchObject({
      exit: 2,
      code: "usage.option-conflict",
      message: expect.stringContaining(
        "option --live-effects cannot be used with --remote: a fork from a remote control plane is always a dry run",
      ) as string,
    });
    expect(errorOf(both)).toMatchObject({
      exit: 2,
      code: "usage.option-conflict",
      message: expect.stringContaining("pass --remote or --records, not both") as string,
    });
    expect(control.calls).toEqual([]);
  });

  it("skips the thread lookup when the source is running, compacted or unreadable", async () => {
    for (const [patch, exit, code] of [
      [{ status: ExecutionHistoryStatus.Running }, 4, "fork.running-header"],
      [{ payloadCompacted: true }, 3, "fork.payload-compacted"],
      [{ checkpointUnreadable: true }, 3, "fork.checkpoint-unreadable"],
    ] as const) {
      control.calls.length = 0;
      control.outcomes.set("getExecution", { ...sourceRecord, ...patch });

      const one = await callFork(
        [sourceRecord.executionId, "--from-step", "writer-agent", "--remote", originOf()],
        { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
      );

      expect(errorOf(one)).toMatchObject({ exit, code });
      expect(control.calls.map((c) => c.method)).toEqual(["getExecution"]);
    }
  });

  it("maps 404, 401, 403, tenant mismatch and unreadable payloads fail-closed", async () => {
    control.calls.length = 0;
    control.outcomes.set("getExecution", undefined);
    expect(
      errorOf(
        await callFork(["missing-id", "--from-step", "writer-agent", "--remote", originOf()], {
          AGBOSS_REMOTE_TOKEN: TOKENS.viewer,
        }),
      ),
    ).toMatchObject({ exit: 3, code: "records.not-found" });

    expect(
      errorOf(
        await callFork(
          [sourceRecord.executionId, "--from-step", "writer-agent", "--remote", originOf()],
          { AGBOSS_REMOTE_TOKEN: "bad-token" },
        ),
      ),
    ).toMatchObject({ exit: 2, code: "remote.unauthenticated" });

    expect(
      errorOf(
        await callFork(
          [
            sourceRecord.executionId,
            "--from-step",
            "writer-agent",
            "--tenant",
            "globex",
            "--remote",
            originOf(),
          ],
          { AGBOSS_REMOTE_TOKEN: TOKENS.acme },
        ),
      ),
    ).toMatchObject({ exit: 2, code: "remote.forbidden" });

    control.outcomes.set("getExecution", recordOf("e-wrong", { tenantId: "other" }));
    expect(
      errorOf(
        await callFork(
          ["e-wrong", "--from-step", "writer-agent", "--tenant", "default", "--remote", originOf()],
          { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
        ),
      ),
    ).toMatchObject({
      exit: 3,
      code: "records.unreadable",
      message: "the control plane returned execution e-wrong for a different tenant than requested",
    });

    control.outcomes.set("getExecution", { executionId: "e-bad" });
    expect(
      errorOf(
        await callFork(["e-bad", "--from-step", "writer-agent", "--remote", originOf()], {
          AGBOSS_REMOTE_TOKEN: TOKENS.viewer,
        }),
      ),
    ).toMatchObject({
      exit: 3,
      code: "records.unreadable",
      message: "the control plane returned an unreadable execution record for e-bad",
    });

    const badItemsFetch: typeof fetch = (url) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      const isList = href.includes("/executions?");
      const body = isList
        ? { ok: true, data: { items: "not-an-array" } }
        : { ok: true, data: sourceRecord };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    expect(
      errorOf(
        await agboss(
          [
            "executions",
            "fork",
            sourceRecord.executionId,
            "--from-step",
            "writer-agent",
            "--remote",
            originOf(),
            ...localAppArgs,
          ],
          CWD,
          { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
          false,
          { fetch: badItemsFetch },
        ),
      ),
    ).toMatchObject({
      exit: 3,
      code: "records.unreadable",
      message: `the control plane returned an unreadable thread listing for ${sourceRecord.threadId}`,
    });

    const badThreadItemFetch: typeof fetch = (url) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      const isList = href.includes("/executions?");
      const body = isList
        ? { ok: true, data: { items: [{ executionId: "bad-item" }] } }
        : { ok: true, data: sourceRecord };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    expect(
      errorOf(
        await agboss(
          [
            "executions",
            "fork",
            sourceRecord.executionId,
            "--from-step",
            "writer-agent",
            "--remote",
            originOf(),
            ...localAppArgs,
          ],
          CWD,
          { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
          false,
          { fetch: badThreadItemFetch },
        ),
      ),
    ).toMatchObject({
      exit: 3,
      code: "records.unreadable",
      message: `the control plane returned an unreadable execution record for thread ${sourceRecord.threadId}`,
    });
  });

  it("refuses to run when context.io.remote is set (mcp-cli --remote) before any request or local surface opens", async () => {
    control.calls.length = 0;
    const one = await agboss(
      [
        "executions",
        "fork",
        sourceRecord.executionId,
        "--from-step",
        "writer-agent",
        ...localAppArgs,
      ],
      CWD,
      {},
      false,
      {
        remote: { base: `${originOf()}/control/v1`, token: TOKENS.viewer, flags: [] },
      },
    );
    expect(errorOf(one)).toMatchObject({
      exit: 2,
      code: "remote.command-unsupported",
      message:
        "agboss executions fork runs the project's application locally and cannot run under a remote MCP server",
    });
    expect(control.calls).toEqual([]);
  });

  it("follows nextCursor pages from the thread listing and rejects invalid or repeated cursors", async () => {
    const secondPrior: ExecutionHistoryRecord = {
      ...priorRecord,
      executionId: "prior-page-2",
      startedAt: new Date(Date.parse(priorRecord.startedAt) + 1000).toISOString(),
    };
    const queries: string[] = [];
    const pagedFetch: typeof fetch = (url) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      queries.push(href);
      const parsed = new URL(href);
      const isList = parsed.pathname.endsWith("/executions");
      const cursor = parsed.searchParams.get("cursor");
      const body = !isList
        ? { ok: true, data: sourceRecord }
        : cursor === null
          ? { ok: true, data: { items: [priorRecord], nextCursor: "page-2" } }
          : { ok: true, data: { items: [secondPrior] } };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    const one = await agboss(
      [
        "executions",
        "fork",
        sourceRecord.executionId,
        "--from-step",
        "file-ticket-action",
        "--mock-action",
        'file-ticket-action={"number":"T-9"}',
        "--remote",
        originOf(),
        ...localAppArgs,
      ],
      CWD,
      {
        AGBOSS_REMOTE_TOKEN: TOKENS.viewer,
        AGBOSS_SQLITE_TEST_PATH: join(CWD, "empty-local.db"),
        AGBOSS_SQLITE_TEST_IDEMPOTENCY: "fork-remote-test-idempotency-0123456789",
        AGBOSS_FORK_TEST_PII: "fork-remote-test-pii-secret-0123456789",
        OPENROUTER_API_KEY: "key",
        OPENROUTER_BASE_URL: `${modelOf().url}/v1`,
      },
      false,
      { fetch: pagedFetch },
    );
    expect(one.code, one.stderr + one.stdout).toBe(0);
    expect(queries).toHaveLength(3);
    expect(new URL(queries[0] ?? "").searchParams.get("tenantId")).toBeNull();
    expect(new URL(queries[1] ?? "").searchParams.get("cursor")).toBeNull();
    expect(new URL(queries[2] ?? "").searchParams.get("cursor")).toBe("page-2");
    expect(new URL(queries[1] ?? "").searchParams.get("tenantId")).toBe("default");

    // send each bad cursor ONCE (undefined on second page) so the single-page checks run independently of seen.has
    for (const [label, cursors] of [
      ["empty", [""]],
      ["number", [42]],
      ["loop", ["loop", "loop"]],
    ] as const) {
      let listCall = 0;
      const badFetch: typeof fetch = (url) => {
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        const isList = href.includes("/executions?");
        const nextCursor = isList ? cursors[listCall++] : undefined;
        const body = isList
          ? {
              ok: true,
              data: { items: [priorRecord], ...(nextCursor === undefined ? {} : { nextCursor }) },
            }
          : { ok: true, data: sourceRecord };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      };
      const bad = await agboss(
        [
          "executions",
          "fork",
          sourceRecord.executionId,
          "--from-step",
          "writer-agent",
          "--remote",
          originOf(),
          ...localAppArgs,
        ],
        CWD,
        { AGBOSS_REMOTE_TOKEN: TOKENS.viewer },
        false,
        { fetch: badFetch },
      );
      expect(errorOf(bad), label).toMatchObject({
        exit: 3,
        code: "records.unreadable",
        message: `the control plane returned an unreadable cursor for thread ${sourceRecord.threadId}`,
      });
    }
  });
});
