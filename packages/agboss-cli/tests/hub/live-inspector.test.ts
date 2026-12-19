/**
 * #1613 AC4 — the live timeline inspector (`agboss dev --inspect`, `agboss hub ui --live`): a server on 127.0.0.1 behind a
 * random token — `401` without it —, that serves an execution's stream as server-sent events; `agboss dev` without
 * `--inspect` opens no port.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionTimelineEvent,
} from "@agboss/core";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { openExecutionStream, type OpenedExecutionStream } from "@agboss/core/internal";
import { SqliteStreamApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.js";
import { startInspector, type Inspector } from "../../src/live/inspector.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-inspector-"));
const TREE = { tenantId: "acme", rootExecutionId: "e1", threadId: "thread-1" };
let opened: OpenedExecutionStream;
let inspector: Inspector;
const asked: unknown[] = [];

const eventOf = (event: ExecutionTimelineEvent, at: number) => ({
  at: new Date(Date.UTC(2026, 11, 1, 9, 0, at)).toISOString(),
  tenantId: "acme",
  rootExecutionId: "e1",
  executionId: "e1",
  workflow: "eval-desk-workflow",
  event,
});

beforeAll(async () => {
  opened = await openExecutionStream(SqliteStreamApplication, {
    processEnv: { AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db") },
  });
  await opened.streams.appendBatch(
    TREE,
    [
      eventOf({ kind: "execution-started", start: "eval-desk-workflow", threadId: "thread-1" }, 0),
      eventOf(
        {
          kind: "tool-call",
          step: { agent: "desk-agent", visit: 1, branch: "e1", attempt: 1 },
          tool: "search",
        },
        1,
      ),
      eventOf({ kind: "execution-ended", status: "finished" }, 2),
    ],
    { maxEventsPerTree: 1000, isTerminal: true },
  );
  inspector = await startInspector(opened, {
    port: 0,
    list: (query) => {
      asked.push(query);
      return Promise.resolve({
        items: [
          asFixture<ExecutionHistoryRecord>({
            executionId: "e1",
            threadId: "th",
            tenantId: "acme",
            workflow: { name: "wf", version: "1" },
            start: { name: "s" },
            status: ExecutionHistoryStatus.Finished,
            startedAt: "2026-12-01T09:00:00.000Z",
            feedback: [],
            anomalies: [],
          }),
        ],
      });
    },
  });
});

afterAll(async () => {
  await inspector.close();
  await opened.close();
  rmSync(CWD, { recursive: true, force: true });
});

const at = (path: string, init?: RequestInit): Promise<Response> =>
  fetch(`http://127.0.0.1:${String(inspector.port)}${path}`, init);

describe("the live inspector (#1613 AC4)", () => {
  it("AC4: it listens on 127.0.0.1 and answers nothing without the token: 401", async () => {
    expect((await at("/")).status).toBe(401);
    expect((await at("/api/executions/e1/stream")).status).toBe(401);
    expect((await at(`/?token=${"0".repeat(64)}`)).status).toBe(401);
  });

  it("AC4: with the token the page opens and carries no CORS header", async () => {
    const page = await at(`/?token=${inspector.token}`);

    expect(page.status).toBe(200);
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
    expect(await page.text()).toContain("Live timeline");
  });

  it("AC4: with the token as a bearer the stream of an execution is server-sent events, ending with the execution", async () => {
    const stream = await at("/api/executions/e1/stream?tenantId=acme", {
      headers: { authorization: `Bearer ${inspector.token}` },
    });

    const text = await stream.text();
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain("id: 1\nevent: execution-started");
    expect(text).toContain("event: execution-ended");
  });

  it("AC4: the picker lists the kept executions of a tenant, compact, behind the token", async () => {
    const refused = await at("/api/executions?tenantId=acme");
    const listed = await at("/api/executions?tenantId=acme&status=finished", {
      headers: { authorization: `Bearer ${inspector.token}` },
    });
    const bad = await at("/api/executions?status=nonsense", {
      headers: { authorization: `Bearer ${inspector.token}` },
    });

    expect(refused.status).toBe(401);
    expect(listed.status).toBe(200);
    expect(
      ((await listed.json()) as { items: { executionId: string }[] }).items.map(
        (item) => item.executionId,
      ),
    ).toEqual(["e1"]);
    expect(asked).toEqual([{ tenantId: "acme", status: "finished", limit: 100 }]);
    expect(bad.status).toBe(400);
  });

  it("AC4: it only reads, and an unknown execution is 404", async () => {
    const headers = { authorization: `Bearer ${inspector.token}` };

    expect((await at("/", { method: "POST", headers })).status).toBe(405);
    expect((await at("/api/executions/nope/stream?tenantId=acme", { headers })).status).toBe(404);
  });
});
