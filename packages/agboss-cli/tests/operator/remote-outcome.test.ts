/**
 * #1626 (review r2, F6): a change whose answer never came may have run. The CLI says so — `remote.outcome-unknown`, an exit code of
 * its own and the read-only command that shows the state — asks once, and keeps `remote.unreachable` for what never left.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agboss, envelope } from "../cli/agboss.js";

const TOKEN = "operator-token-value-0123456789-0123456789-0123456789";

let server: Server;
let origin: string;
let empty: string;
let asked: string[];
let answerWith: RequestListener;
beforeEach(async () => {
  asked = [];
  server = createServer((req, res) => {
    req.resume();
    req.once("end", () => {
      asked.push(`${String(req.method)} ${String(req.url)}`);
      answerWith(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  empty = mkdtempSync(join(tmpdir(), "agboss-1626-outcome-"));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  rmSync(empty, { recursive: true, force: true });
});

interface Failure {
  readonly code: string;
  readonly exitCode: number;
  readonly message: string;
  readonly hint?: string;
  readonly nextCommand?: string;
}

const run = async (argv: string[], fetcher?: typeof fetch) => {
  const result = await agboss(
    [...argv, "--remote", origin, "--json"],
    empty,
    { AGBOSS_REMOTE_TOKEN: TOKEN },
    false,
    fetcher === undefined ? {} : { fetch: fetcher },
  );
  return { exit: result.code, error: (envelope(result) as { error?: Failure }).error };
};

const reset: RequestListener = (req) => {
  req.socket.destroy();
};
const cutOff: RequestListener = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json", "content-length": "500" });
  res.write('{"ok":true,', () => {
    res.destroy();
  });
};
const gateway: RequestListener = (_req, res) => {
  res.writeHead(504, { "content-type": "text/html" }).end("<h1>504 Gateway Time-out</h1>");
};
const nonsense: RequestListener = (_req, res) => {
  res.writeHead(200, { "content-type": "text/html" }).end("<h1>sign in</h1>");
};

const CANCEL = ["threads", "cancel", "t1", "--any-owner", "--tenant", "acme", "--yes"];

describe("#1626 F6: a change whose answer was lost", () => {
  it.each([
    ["the connection was reset", reset],
    ["the answer was cut off", cutOff],
    ["a gateway gave up waiting", gateway],
    ["the answer is not the control plane's", nonsense],
  ])("%s: its outcome is unknown, and it was asked once", async (_what, listener) => {
    answerWith = listener;
    const { exit, error } = await run(CANCEL);
    expect([exit, error?.exitCode, error?.code]).toEqual([9, 9, "remote.outcome-unknown"]);
    expect(error?.message).toContain("may have run");
    expect(error?.message).not.toContain("could not be reached");
    expect(asked).toEqual(["POST /control/v1/threads/t1/cancel"]);
  });

  it("a timeout is the same, asked once", async () => {
    let times = 0;
    const { exit, error } = await run(CANCEL, () => {
      times += 1;
      return Promise.reject(new DOMException("timed out", "TimeoutError"));
    });
    expect([exit, error?.code, times]).toEqual([9, "remote.outcome-unknown", 1]);
  });

  it.each([
    [
      ["threads", "cancel", "t1", "--any-owner", "--tenant", "acme", "--yes"],
      "threads history t1",
      " --tenant acme",
    ],
    [["threads", "stop", "t1", "--yes"], "threads history t1", ""],
    [["threads", "pause", "it's; t1"], `threads history 'it'\\''s; t1'`, ""],
    [["executions", "feedback", "e1", "--score", "1", "--kind", "k"], "executions get e1", ""],
    [["pauses", "timeout", "p-secret", "--clear", "--yes"], "pauses list", ""],
  ])("%j names the read-only command that shows the state", async (argv, check, tenant) => {
    answerWith = reset;
    const { error } = await run(argv);
    expect(error?.code).toBe("remote.outcome-unknown");
    expect(error?.nextCommand).toBe(`agboss ${check} --remote ${origin}/control/v1${tenant}`);
    expect(JSON.stringify(error)).not.toContain("p-secret");
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it("the command it names runs", async () => {
    answerWith = reset;
    const next = (await run(CANCEL)).error?.nextCommand ?? "";
    answerWith = (_req, res) => {
      res.writeHead(200).end('{"ok":true,"data":[]}');
    };
    const read = await agboss([...next.split(" ").slice(1), "--json"], empty, {
      AGBOSS_REMOTE_TOKEN: TOKEN,
    });
    expect(read.code, read.stderr).toBe(0);
    expect(asked.at(-1)).toBe("GET /control/v1/threads/t1/history?tenantId=acme");
  });
});

describe("#1626 F6: what surely changed nothing keeps its own code", () => {
  it.each([
    ["a read", ["threads", "history", "t1"]],
    ["a dry run", ["threads", "cancel", "t1", "--dry-run"]],
  ])("%s that was reset is remote.unreachable", async (_what, argv) => {
    answerWith = reset;
    const { exit, error } = await run(argv);
    expect([exit, error?.code]).toEqual([1, "remote.unreachable"]);
  });

  it("a change that never left (nobody listens) is remote.unreachable", async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    const { exit, error } = await run(CANCEL);
    expect([exit, error?.code]).toEqual([1, "remote.unreachable"]);
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  it("a change the control plane itself refused or failed keeps what it said", async () => {
    const answers: [number, string, string][] = [
      [409, "execution.held", "execution.held"],
      [503, "control.audit-unavailable", "remote.audit-unavailable"],
      [500, "control.failed", "remote.server-error"],
    ];
    for (const [status, code, shown] of answers) {
      answerWith = (_req, res) => {
        res.writeHead(status).end(JSON.stringify({ ok: false, error: { code, message: "x" } }));
      };
      expect((await run(CANCEL)).error?.code).toBe(shown);
    }
  });
});
