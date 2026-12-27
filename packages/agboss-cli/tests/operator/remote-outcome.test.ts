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
import { wasNeverSent } from "../../src/operator/remote-outcome.js";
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

const run = async (argv: string[], fetcher?: typeof fetch, last: readonly string[] = []) => {
  const result = await agboss(
    [...argv, "--remote", origin, "--json", ...last],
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

const saying =
  (status: number, error: object): RequestListener =>
  (_req, res) => {
    res.writeHead(status).end(JSON.stringify({ ok: false, error }));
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

  it("settle-outbound without --yes sends nothing and names where to look the call up", async () => {
    const { error } = await run([
      ...["executions", "settle-outbound", "c1", "--outcome", "executed", "--reason", "r"],
      ...["--tenant", "acme"],
    ]);
    expect(error?.code).toBe("usage.confirmation-required");
    expect(error?.nextCommand).toBe(
      `agboss executions pending-outbound --tenant acme --remote ${origin} --json`,
    );
    expect(asked).toEqual([]);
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
      "threads history",
      " --tenant acme t1",
    ],
    [["threads", "stop", "t1", "--yes"], "threads history", " t1"],
    [["threads", "pause", "it's; t1"], "threads history", ` 'it'\\''s; t1'`],
    [["executions", "feedback", "e1", "--score", "1", "--kind", "k"], "executions get", " e1"],
    [
      [
        "executions",
        "settle-outbound",
        "c1",
        "--outcome",
        "executed",
        "--reason",
        "r",
        "--actor",
        "a",
        "--yes",
      ],
      "executions pending-outbound",
      "",
    ],
    [["pauses", "timeout", "p-secret", "--clear", "--yes"], "pauses list", ""],
    // G8: what begins with a dash is an id and a value, never an option
    [["threads", "stop", "--tenant=-acme", "--yes"], "threads history", " --tenant=-acme -- -t1"],
  ])("%j names the read-only command that shows the state", async (argv, check, rest) => {
    answerWith = reset;
    const { error } = await run(argv, undefined, rest.endsWith("-- -t1") ? ["--", "-t1"] : []);
    expect(error?.code).toBe("remote.outcome-unknown");
    expect(error?.nextCommand).toBe(`agboss ${check} --remote ${origin}/control/v1${rest}`);
    expect(JSON.stringify(error)).not.toContain("p-secret");
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it.each([
    ["t1", [...CANCEL], []],
    ["-t1", CANCEL.filter((word) => word !== "t1"), ["--", "-t1"]],
  ])("the command it names runs, for the thread %s", async (id, argv, last) => {
    answerWith = reset;
    const next = (await run(argv, undefined, last)).error?.nextCommand ?? "";
    answerWith = (_req, res) => {
      res.writeHead(200).end('{"ok":true,"data":[]}');
    };
    const read = await agboss(next.split(" ").slice(1), empty, { AGBOSS_REMOTE_TOKEN: TOKEN });
    expect(read.code, read.stderr).toBe(0);
    expect(asked.at(-1)).toBe(`GET /control/v1/threads/${id}/history?tenantId=acme`);
  });

  it.each([
    [500, { code: "control.failed" }],
    [500, { code: "step.action", mayHaveRun: true }],
    [502, { code: "gateway.bad" }],
    // whatever its status: the control plane says itself that the change may have been made
    [409, { code: "execution.held", mayHaveRun: true }],
  ])("G2: a %i that says %j is of unknown outcome, asked once", async (status, failure) => {
    answerWith = saying(status, { ...failure, message: "x" });
    const { exit, error } = await run(CANCEL);
    expect([exit, error?.code]).toEqual([9, "remote.outcome-unknown"]);
    expect(error?.message).toContain("may have run");
    expect(error?.message).not.toContain("did not arrive");
    expect(error?.message).toContain(failure.code);
    expect(error?.nextCommand).toContain("agboss threads history");
    expect(asked).toHaveLength(1);
  });
});

describe("#1664: a scoring whose answer was lost", () => {
  const SCORE = [
    ...["reflect", "score", "--tenant", "acme", "--workflow", "support", "--max-spend", "0.5"],
    ...["--max-tokens", "900", "--sample", "0.2", "--since", "7d"],
  ];
  /** Every call runs into the time limit; the bodies that were sent. */
  const timedOut = () => {
    const sent: unknown[] = [];
    const fetcher: typeof fetch = (_url, init) => {
      sent.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
      return Promise.reject(new DOMException("timed out", "TimeoutError"));
    };
    return { sent, fetcher };
  };

  it("names the command that asks for the same request again, under the key it made", async () => {
    const { sent, fetcher } = timedOut();

    const { exit, error } = await run(SCORE, fetcher);
    const next = (error?.nextCommand ?? "").split(" ").slice(1);
    await agboss(next, empty, { AGBOSS_REMOTE_TOKEN: TOKEN }, false, { fetch: fetcher });

    expect([exit, error?.code]).toEqual([9, "remote.outcome-unknown"]);
    expect(error?.hint).toContain("within the same limits");
    expect(next.slice(0, 2)).toEqual(["reflect", "score"]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      ...{ tenantId: "acme", workflow: "support", maxSpendUsd: 0.5, maxTokens: 900 },
      ...{ sampleRate: 0.2, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u) },
    });
    // the start too: a duration counted again would be another request
    expect(sent[1]).toEqual(sent[0]);
  });

  it("keeps the key it was given, and names no option that was not", async () => {
    const { fetcher } = timedOut();
    const asked = ["reflect", "score", "--workflow", "support", "--idempotency-key=-n24"];

    const { error } = await run(asked, fetcher);

    expect(error?.nextCommand).toBe(
      `agboss reflect score --workflow support --idempotency-key=-n24 --remote ${origin}/control/v1 --tenant default`,
    );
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

  it("a server error of a read or a dry run is a server error", async () => {
    answerWith = saying(500, { code: "control.failed", message: "x" });
    for (const argv of [
      ["threads", "history", "t1"],
      ["threads", "cancel", "t1", "--dry-run"],
    ]) {
      const { exit, error } = await run(argv);
      expect([exit, error?.code]).toEqual([1, "remote.server-error"]);
    }
  });

  it("a change the control plane itself refused before it ran keeps what it said", async () => {
    const answers: [number, string, string][] = [
      [409, "execution.held", "execution.held"],
      [503, "control.audit-unavailable", "remote.audit-unavailable"],
      // nobody was let in: nothing was asked of the application
      [500, "control.authentication-failed", "remote.server-error"],
    ];
    for (const [status, code, shown] of answers) {
      answerWith = saying(status, { code, message: "x" });
      expect((await run(CANCEL)).error?.code).toBe(shown);
    }
  });
});

describe("#1626 G6: a request that was never sent", () => {
  const failed = (cause: object) => () =>
    Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), cause) }));
  it.each([
    [{ code: "EHOSTUNREACH", syscall: "connect" }, "remote.unreachable"],
    [{ code: "ENETUNREACH", syscall: "connect" }, "remote.unreachable"],
    [{ code: "ENOTFOUND", syscall: "getaddrinfo" }, "remote.unreachable"],
    [{ code: "EAI_AGAIN", syscall: "getaddrinfo" }, "remote.unreachable"],
    [{ code: "UND_ERR_CONNECT_TIMEOUT" }, "remote.unreachable"],
    [{ code: "CERT_HAS_EXPIRED" }, "remote.unreachable"],
    [{ code: "DEPTH_ZERO_SELF_SIGNED_CERT" }, "remote.unreachable"],
    [{ code: "ERR_TLS_CERT_ALTNAME_INVALID" }, "remote.unreachable"],
    [{ code: "SELF_SIGNED_CERT_IN_CHAIN" }, "remote.unreachable"],
    // the route was lost under an open connection: the request may have arrived
    [{ code: "EHOSTUNREACH", syscall: "read" }, "remote.outcome-unknown"],
    [{ code: "ENETUNREACH", syscall: "write" }, "remote.outcome-unknown"],
    [{ code: "EHOSTUNREACH" }, "remote.outcome-unknown"],
    [{ code: "ECONNREFUSED", syscall: "read" }, "remote.outcome-unknown"],
  ])("%j is %s", async (cause, code) => {
    expect((await run(CANCEL, failed(cause))).error?.code).toBe(code);
  });

  it("two addresses that both refused the connection sent nothing; one that broke later may have", async () => {
    const refused = { code: "ECONNREFUSED", syscall: "connect" };
    const both = (second: object) =>
      failed({ code: "ECONNREFUSED", errors: [Object.assign(new Error("a"), refused), second] });
    const never = await run(CANCEL, both(Object.assign(new Error("b"), refused)));
    expect(never.error?.code).toBe("remote.unreachable");
    const late = { code: "ECONNREFUSED", syscall: "read" };
    const maybe = await run(CANCEL, both(Object.assign(new Error("b"), late)));
    expect(maybe.error?.code).toBe("remote.outcome-unknown");
  });

  it("never reports never-sent when AggregateError has >64 entries, non-objects, throwing getters, or a misleading cause", () => {
    const refused = () =>
      Object.assign(new Error("r"), { code: "ECONNREFUSED", syscall: "connect" });
    const resetErr = Object.assign(new Error("reset"), { code: "ECONNRESET", syscall: "read" });

    // 65 entries: 64 refused + 1 reset at index 64
    const wide = new AggregateError([...Array.from({ length: 64 }, refused), resetErr], "wide");
    expect(wasNeverSent(new TypeError("fetch failed", { cause: wide }))).toBe(false);

    // 65 deep nested AggregateErrors ending in reset
    let deep: Error = resetErr;
    for (let i = 0; i < 65; i += 1) deep = new AggregateError([deep], `d-${String(i)}`);
    expect(wasNeverSent(new TypeError("fetch failed", { cause: deep }))).toBe(false);

    // non-object item in errors
    const withText = new AggregateError([refused(), "boom"], "text");
    expect(wasNeverSent(new TypeError("fetch failed", { cause: withText }))).toBe(false);

    // throwing index getter
    const badItems: unknown[] = [refused()];
    Object.defineProperty(badItems, 1, {
      get() {
        throw new Error("getter boom");
      },
    });
    const withThrow = new AggregateError([], "throw");
    Object.defineProperty(withThrow, "errors", { value: badItems });
    expect(wasNeverSent(new TypeError("fetch failed", { cause: withThrow }))).toBe(false);

    // AggregateError whose .errors are all refused, but .cause is ECONNRESET (must NOT follow .cause)
    const aggWithCause = new AggregateError([refused()], "ok-errors", { cause: resetErr });
    expect(wasNeverSent(new TypeError("fetch failed", { cause: aggWithCause }))).toBe(true);

    // AggregateError containing an empty nested AggregateError must not treat the empty child as never-sent
    const withEmptyChild = new AggregateError(
      [refused(), new AggregateError([], "empty")],
      "outer",
    );
    expect(wasNeverSent(new TypeError("fetch failed", { cause: withEmptyChild }))).toBe(false);

    // Cycle of objects with no leaf must fail closed
    const cycleA: { errors: unknown[] } = { errors: [] };
    const cycleB: { errors: unknown[] } = { errors: [cycleA] };
    cycleA.errors.push(cycleB);
    expect(wasNeverSent(new TypeError("fetch failed", { cause: cycleA }))).toBe(false);

    // Getter that succeeds during walkErrors and throws on the second read in hasNestedErrors
    let readCount = 0;
    const flakyErrors = { code: "ECONNREFUSED", syscall: "connect" };
    Object.defineProperty(flakyErrors, "errors", {
      get() {
        readCount += 1;
        if (readCount === 1) return [];
        throw new Error("second read boom");
      },
    });
    expect(
      wasNeverSent(
        new TypeError("fetch failed", { cause: new AggregateError([refused(), flakyErrors]) }),
      ),
    ).toBe(false);

    // Getter that throws on first read (walkErrors.threw) and returns [] on second read
    let walkThrowCount = 0;
    const refusedWalkThrow = { code: "ECONNREFUSED", syscall: "connect" };
    Object.defineProperty(refusedWalkThrow, "errors", {
      get() {
        walkThrowCount += 1;
        if (walkThrowCount === 1) throw new Error("first read boom");
        return [];
      },
    });
    expect(wasNeverSent(new TypeError("fetch failed", { cause: refusedWalkThrow }))).toBe(false);

    // Over MAX_ERROR_WALK (4096) entries with reset after the truncation boundary
    const truncated = new AggregateError(
      [...Array.from({ length: 4096 }, refused), resetErr],
      "truncated",
    );
    expect(wasNeverSent(new TypeError("fetch failed", { cause: truncated }))).toBe(false);
  });
});

describe("#1626 G7: who the user expects to be", () => {
  it("is sent percent-encoded: an id of any alphabet reaches the control plane", async () => {
    let headers: Record<string, unknown> = {};
    answerWith = (req, res) => {
      headers = req.headers;
      res.writeHead(200).end('{"ok":true,"data":{}}');
    };
    const { exit } = await run([...CANCEL, "--actor", "Иван 50%", "--org", "Ops/1"]);
    expect(exit).toBe(0);
    expect(headers["x-agboss-expected-actor"]).toBe(encodeURIComponent("Иван 50%"));
    expect(headers["x-agboss-expected-org"]).toBe("Ops%2F1");
  });
});
