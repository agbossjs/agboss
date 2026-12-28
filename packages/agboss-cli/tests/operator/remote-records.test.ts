/** #1626 (AC5): `agboss executions export | stats | watch` against `--remote`: a file that is whole or absent, and a stream read from a cursor. */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionError } from "@agboss/core";
import { ControlPlane, TOKENS } from "./control-plane.js";

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
});
afterEach(async () => {
  await plane.stop();
});

const line = (executionId: string): string =>
  JSON.stringify({ kind: "agboss.execution-record", schema: 1, executionId });

const EXPORT = ["executions", "export", "--tenant", "acme", "--out", "out/acme.jsonl"];

describe("#1626 AC5: agboss executions export --remote", () => {
  it("writes the lines the server sends, as a local export does", async () => {
    plane.infrastructure.records = [{ executionId: "e1" }, { executionId: "é2" }];
    const { exit, body, stderr } = await plane.run(EXPORT);
    expect(exit, stderr).toBe(0);
    expect(body).toMatchObject({
      result: { records: 2, tenantId: "acme", file: "out/acme.jsonl" },
      created: ["out/acme.jsonl"],
    });
    expect(readFileSync(join(plane.cwd, "out/acme.jsonl"), "utf8")).toBe(
      `${line("e1")}\n${line("é2")}\n`,
    );
  });

  it("asks for the period, the running ones and every tenant as given", async () => {
    const bodies: string[] = [];
    plane.answerWith = (req, res) => {
      req.on("data", (chunk: Buffer) => bodies.push(chunk.toString("utf8")));
      req.on("end", () => res.end());
    };
    const { exit, body } = await plane.run([
      ...["executions", "export", "--all-tenants", "--out", "all.jsonl", "--include-running"],
      ...["--since", "2026-10-16", "--until", "2026-11-01T09:00:00Z"],
    ]);
    expect([exit, body.result]).toEqual([0, { records: 0, tenantId: null, file: "all.jsonl" }]);
    expect(JSON.parse(bodies.join(""))).toEqual({
      allTenants: true,
      since: "2026-10-16T00:00:00.000Z",
      until: "2026-11-01T09:00:00.000Z",
      includeRunning: true,
    });
  });

  it.each([
    [
      "the server failed half way",
      (res: ServerResponse) => res.end('{"kind":"error","code":"control.stream-failed"}\n'),
    ],
    ["the connection broke", (res: ServerResponse) => res.destroy()],
    ["a line is no record", (res: ServerResponse) => res.end('{"kind":"other"}\n')],
    ["a line is not JSON", (res: ServerResponse) => res.end("<h1>\n")],
  ])("%s: exit 1 and no file that looks whole", async (_what, finish) => {
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${line("e1")}\n`, () => {
        finish(res);
      });
    };
    const { exit, body } = await plane.run(EXPORT);
    expect([exit, body.error?.code]).toEqual([1, "remote.stream-broken"]);
    expect(existsSync(join(plane.cwd, "out/acme.jsonl"))).toBe(false);
    expect(readdirSync(join(plane.cwd, "out"))).toEqual([]);
  });

  it("the records are the user's alone, and a link left at the partial file's name is not followed", async () => {
    plane.infrastructure.records = [{ executionId: "e1" }];
    const [file, other] = [join(plane.cwd, "out/acme.jsonl"), join(plane.cwd, "other.txt")];
    mkdirSync(join(plane.cwd, "out"));
    writeFileSync(other, "mine");
    symlinkSync(other, `${file}.${String(process.pid)}.partial`);
    const { exit, stderr } = await plane.run(EXPORT);

    expect(exit, stderr).toBe(0);
    expect(readFileSync(other, "utf8")).toBe("mine");
    expect(readFileSync(file, "utf8")).toBe(`${line("e1")}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a refusal keeps its code; a request that got no answer changed nothing", async () => {
    const viewer = await plane.run(EXPORT, TOKENS.VIEWER);
    expect([viewer.exit, viewer.body.error?.code]).toEqual([2, "control.capability-forbidden"]);
    plane.answerWith = (req) => {
      req.socket.destroy();
    };
    const lost = await plane.run(EXPORT);
    expect([lost.exit, lost.body.error?.code]).toEqual([1, "remote.unreachable"]);
  });
});

describe("#1626: an application that keeps no execution records", () => {
  it.each([
    ["export", EXPORT, "records.not-kept"],
    ["stats", ["executions", "stats", "--tenant", "acme"], "records.not-kept"],
    ["list", ["executions", "list"], "records.not-kept"],
    ["get", ["executions", "get", "e1"], "records.not-kept"],
    [
      "feedback",
      ["executions", "feedback", "e1", "--score", "1", "--kind", "k"],
      "history.not-configured",
    ],
  ])(
    "%s is records.not-kept, exit 3, as locally, and writes no file",
    async (_what, argv, code) => {
      plane.answerWith = (_req, res) => {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code, message: "none" } }));
      };
      const { exit, body } = await plane.run(argv);

      expect([exit, body.error?.code]).toEqual([3, "records.not-kept"]);
      expect(body.error?.message).toContain("retention: { executionRecords }");
      expect(existsSync(join(plane.cwd, "out/acme.jsonl"))).toBe(false);
    },
  );
});

describe("#1626 AC5: agboss executions stats --remote", () => {
  it("the instance's stats, in the file a local call writes", async () => {
    const stats = [{ workflow: "w", start: "s", source: "execution-history", sampleCount: 3 }];
    plane.outcomes.set("executionExpectations", stats);
    const { exit, body, stderr } = await plane.run([
      ...["executions", "stats", "--tenant", "acme", "--window", "7d", "--max-samples", "50"],
      ...["--build", "all"],
    ]);
    expect(exit, stderr).toBe(0);
    expect(plane.calls[0]?.args).toEqual([
      { tenantId: "acme", windowMs: 604_800_000, maxSamples: 50, build: "all" },
    ]);
    expect(body.result).toMatchObject({ kind: "agboss.expectation-stats", schema: 1, stats });
    const written = await plane.run([
      ...["executions", "stats", "--all-tenants", "--output", "stats.json"],
    ]);
    expect(written.body).toMatchObject({
      result: { starts: 1, file: "stats.json" },
      created: ["stats.json"],
    });
    expect(JSON.parse(readFileSync(join(plane.cwd, "stats.json"), "utf8"))).toMatchObject({
      stats,
    });
  });

  it("says that the figures are one instance's, which one and for what period: in the text, the result and the file", async () => {
    plane.outcomes.set("executionExpectations", [{ workflow: "w", start: "s", sampleCount: 3 }]);
    const stats = ["executions", "stats", "--tenant", "acme", "--window", "2h"];
    const { stderr, body } = await plane.run(stats);
    const { scope, instance } = body.result as {
      readonly scope: string;
      readonly instance: { readonly window: { readonly from: string; readonly to: string } };
    };

    expect(scope).toBe("instance");
    expect(instance).toMatchObject({ instanceId: "i-7", startedAt: "2026-12-24T08:00:00.000Z" });
    const { from, to } = instance.window;
    expect(Date.parse(to) - Date.parse(from)).toBe(7_200_000);
    expect(stderr).toContain(
      `one instance only, not the whole cluster: i-7 (running since 2026-12-24T08:00:00.000Z), executions that ended on it from ${from} to ${to}`,
    );

    const written = await plane.run([...stats, "--output", "stats.json"]);
    expect(written.body.result).toMatchObject({
      scope: "instance",
      instance: { instanceId: "i-7" },
    });
    expect(JSON.parse(readFileSync(join(plane.cwd, "stats.json"), "utf8"))).toMatchObject({
      scope: "instance",
      instance: { instanceId: "i-7" },
    });
  });

  it("a window or a count it does not read is refused before anything is sent", async () => {
    for (const option of [
      ["--window", "soon"],
      ["--max-samples", "0"],
    ]) {
      const { exit } = await plane.run(["executions", "stats", "--tenant", "acme", ...option]);
      expect(exit).toBe(2);
    }
    expect(plane.asked).toEqual([]);
  });
});

const event = (sequence: number, kind: string, more: object = {}) => ({
  sequence,
  at: "2026-01-01T00:00:00.000Z",
  event: { kind, ...more },
});

describe("#1626 AC5: agboss executions watch --remote", () => {
  it("one event per line and the envelope last, from the cursor given", async () => {
    const events = [event(6, "text-delta", { delta: "hé\u2028llo" }), event(7, "execution-ended")];
    plane.outcomes.set("watchExecution", async function* () {
      await Promise.resolve();
      yield* events;
    });
    const { exit, body, stdout, stderr } = await plane.run(
      ["executions", "watch", "e/1", "--tenant", "acme", "--after", "5"],
      TOKENS.VIEWER,
    );
    expect(exit, stderr).toBe(0);
    expect(stderr).toBe("");
    expect(body.warnings).toEqual([]);
    expect(plane.calls[0]?.args[0]).toBe("e/1");
    expect(plane.calls[0]?.args[1]).toMatchObject({ tenantId: "acme", afterSequence: 5 });
    expect(
      stdout
        .split("\n")
        .slice(0, 2)
        .map((one) => JSON.parse(one) as unknown),
    ).toEqual(events);
    expect(body.result).toEqual({ events: 2 });
  });

  it.each([
    [
      "execution.unknown-execution",
      new ExecutionError.UnknownExecution({ executionId: "e1" } as never),
    ],
    ["execution.erased", new ExecutionError.Erased({ rootExecutionId: "e1" })],
  ])("%s is exit 3, as locally", async (code, error) => {
    // refused by its first read
    plane.outcomes.set("watchExecution", () => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
    }));
    const { exit, body } = await plane.run(["executions", "watch", "e1"]);
    expect([exit, body.error?.code]).toEqual([3, code]);
  });

  it("an erasure while it streams ends it with its code", async () => {
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('retry: 1000\n\n: keep-alive\n\nevent: error\ndata: {"code":"execution.erased"}\n\n');
    };
    const { exit, body } = await plane.run(["executions", "watch", "e1"]);
    expect([exit, body.error?.code]).toEqual([3, "execution.erased"]);
  });

  it("a stream that broke says so, and how to go on after the last event read", async () => {
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`id: 3\nevent: x\ndata: ${JSON.stringify(event(3, "tool-call"))}\n\n`, () => {
        res.destroy();
      });
    };
    const { exit, body } = await plane.run(["executions", "watch", "e1", "--tenant", "acme"]);
    expect([exit, body.error?.code]).toEqual([1, "remote.stream-broken"]);
    expect(body.error?.nextCommand).toBe(
      `agboss executions watch --after 3 --remote ${plane.origin}/control/v1 --tenant acme e1`,
    );
  });

  it("a frame that is no event is not shown as one", async () => {
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"event":{"kind":"constructor"}}\n\n');
    };
    const { exit, body } = await plane.run(["executions", "watch", "e1"]);
    expect([exit, body.error?.code]).toEqual([1, "remote.stream-broken"]);
  });

  it("ignores non-blank comment and retry lines inside a multi-line data frame", async () => {
    const payload = JSON.stringify(event(1, "text-delta", { delta: "ok" }));
    const split = payload.indexOf(",") + 1;
    plane.answerWith = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${payload.slice(0, split)}\n: keep-alive\nretry: 1000\ndata: ${payload.slice(split)}\n\n`,
      );
    };
    const { exit, body, stdout, stderr } = await plane.run(["executions", "watch", "e1"]);
    expect(exit, stderr).toBe(0);
    expect(JSON.parse(stdout.split("\n")[0] ?? "")).toEqual(
      event(1, "text-delta", { delta: "ok" }),
    );
    expect(body.result).toEqual({ events: 1 });
  });

  it("--no-follow is refused: the control plane streams until the execution ends", async () => {
    const { exit, body } = await plane.run([
      ...["executions", "watch", "e1", "--no-follow", "--tenant", "acme"],
    ]);
    expect([exit, body.error?.code]).toEqual([2, "remote.option-unsupported"]);
    expect(body.error?.message).toContain(
      "--no-follow is not taken remotely: the control plane streams until the execution ends",
    );
    // what to use instead, ready to run
    expect(body.error?.hint).toContain("agboss executions get <executionId>");
    expect(body.error?.nextCommand).toBe(
      `agboss executions get e1 --tenant acme --remote ${plane.origin}`,
    );
    expect(plane.asked).toEqual([]);
  });
});
