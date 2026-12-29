/** #1619: the fetch of an MCP HTTP server on its own: what each request carries, and that a call that ended sends nothing more. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { declaredHeadersOf } from "../../src/cloud/live-headers.js";
import { McpError } from "../../src/core/error-families/remote-errors.js";
import { SecretUnavailableError } from "../../src/environments/secret-runtime.js";
import type { OutboundHttpRequest } from "../../src/mesh/outbound-http.js";
import { withAnswerWatch } from "../../src/mesh/remote-answer-watch.js";
import { callFailureOf, MAY_HAVE_RUN } from "../../src/tools/mcp/call-failure.js";
import { inCall, mcpFetchOf } from "../../src/tools/mcp/live-fetch.js";
import { McpSessionLost } from "../../src/tools/mcp/session-lost.js";
import { rotating, TestStore } from "../environments/support/rotating.js";

const URL0 = "https://mcp.example/mcp";
const POST = { method: "POST", body: "{}" };
const never = new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A server whose key the store holds as `k1` at the start and as `k2` from then on; it admits `k2`. `meshHeader` null: no mesh. */
async function server(
  dynamic: () => Promise<Record<string, string>> = () => Promise.resolve({}),
  meshHeader: ((request: OutboundHttpRequest) => string | undefined) | null = () => "signed",
) {
  const store = new TestStore("k1");
  const { manager, secrets } = await rotating([["ref", store]]);
  store.value = "k2";
  const seen: Record<string, string>[] = [];
  vi.stubGlobal("fetch", (_input: unknown, init: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    seen.push(headers);
    return Promise.resolve(new Response("", { status: headers["x-key"] === "k2" ? 200 : 401 }));
  });
  const live = {
    get headers() {
      return declaredHeadersOf({ "x-key": secrets[0], "X-Both": "declared" });
    },
  };
  return { store, manager, seen, send: mcpFetchOf(live, dynamic, meshHeader ?? undefined) };
}

describe("#1619: an MCP request", () => {
  it("carries the declared headers, the class's over them, the SDK's own last, and is sent again once renewed", async () => {
    let asked = 0;
    const { manager, seen, send } = await server(() => {
      asked += 1;
      return Promise.resolve({ "x-both": `dynamic-${String(asked)}`, accept: "never" });
    });

    const answer = await send(URL0, { ...POST, headers: { Accept: "text/event-stream" } });

    expect(answer.status).toBe(200);
    const last = { accept: "text/event-stream", "x-agboss-mesh": "signed" };
    expect(seen).toEqual([
      { "x-key": "k1", "x-both": "dynamic-1", ...last },
      { "x-key": "k2", "x-both": "dynamic-2", ...last },
    ]);
    await manager.close();
  });

  it("is sent again inside a call that goes on, and not once the call or the transport has ended", async () => {
    const going = await server();
    await inCall(never, () => going.send(URL0, POST));
    expect(going.seen).toHaveLength(2);
    await going.manager.close();

    const ended = await server();
    let late: Promise<Response> | undefined;
    // the call ends (its timeout) before its request is answered
    await inCall(never, () => {
      late = ended.send(URL0, POST);
      return Promise.resolve();
    });
    expect((await late)?.status).toBe(401);
    expect(ended.seen).toHaveLength(1);
    await ended.manager.close();

    const left = await server();
    await inCall(AbortSignal.abort(), () => left.send(URL0, POST));
    expect(left.seen).toHaveLength(1);
    await left.manager.close();

    const closed = await server();
    await closed.send(URL0, { ...POST, signal: AbortSignal.abort() });
    expect(closed.seen).toHaveLength(1);
    await closed.manager.close();
  });

  it("is not sent again when the call ends while getHeaders() makes the second request's headers", async () => {
    let open = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    let asked = 0;
    const { manager, seen, send } = await server(async () => {
      asked += 1;
      if (asked === 2) await slow;
      return {};
    });
    let late: Promise<Response> | undefined;
    await inCall(never, async () => {
      late = send(URL0, POST);
      await vi.waitFor(() => {
        expect(asked).toBe(2);
      });
    });

    open();

    expect((await late)?.status).toBe(401);
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it("keeps the idempotency key getHeaders() made for the first request, whatever its case", async () => {
    let made = 0;
    const { manager, seen, send } = await server(() => {
      made += 1;
      const key = `key-${String(made)}`;
      return Promise.resolve({
        "Idempotency-Key": key,
        "x-idempotency-key": key,
        "x-idempotency-key-id": key,
      });
    });

    await send(URL0, POST);

    expect(seen.map((one) => one["idempotency-key"])).toEqual(["key-1", "key-1"]);
    expect(seen.map((one) => one["x-idempotency-key"])).toEqual(["key-1", "key-1"]);
    expect(seen.map((one) => one["x-idempotency-key-id"])).toEqual(["key-1", "key-2"]);
    await manager.close();
  });

  const callOf = (params: object) => ({
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params }),
  });
  const KEYED = callOf({ name: "pay", _meta: { callId: "call-1" } });
  const KEYLESS = callOf({ name: "pay", _meta: { traceparent: "t" } });

  it("a call whose first request's headers are ready only after it ended is not sent at all; its cancellation is", async () => {
    let open = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { manager, seen, send } = await server(async () => {
      await slow;
      return {};
    });
    const cancelled = JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" });
    let late: Promise<unknown> | undefined;
    let batch: Promise<unknown> | undefined;
    let notice: Promise<Response> | undefined;
    const failure = (error: unknown): unknown => error;
    await inCall(never, () => {
      late = send(URL0, KEYED).catch(failure);
      batch = send(URL0, { method: "POST", body: `[${KEYED.body}]` }).catch(failure);
      return Promise.resolve();
    });
    open();
    expect(await late).toMatchObject({ name: "AbortError" });
    expect(await batch).toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(0);

    await inCall(AbortSignal.abort(), () => {
      notice = send(URL0, { method: "POST", body: cancelled });
      return notice;
    });
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  /** What `send` gives in a call to an AGBoss application, or to another server. */
  const callTo = (isAGBoss: boolean, send: () => Promise<Response>): Promise<Response> =>
    withAnswerWatch(
      isAGBoss,
      () => inCall(never, send),
      (error) => error,
    );

  it.each<[string, boolean, RequestInit, (() => string | undefined) | null, object]>([
    ["with no callId", true, KEYLESS, () => "signed", {}],
    [
      "with no callId but a key in a header",
      true,
      KEYLESS,
      () => "signed",
      { "Idempotency-Key": "k" },
    ],
    ["to a server that is no AGBoss application", false, KEYED, () => "signed", {}],
    ["that the mesh does not sign", true, KEYED, () => undefined, {}],
    ["with no mesh", true, KEYED, null, {}],
  ])(
    "a call %s is sent once after a 401; the next one has the new credential",
    async (...given) => {
      const [, isAGBoss, init, meshHeader, headers] = given;
      const dynamic = () => Promise.resolve(headers as Record<string, string>);
      const { manager, seen, send } = await server(dynamic, meshHeader);

      expect((await callTo(isAGBoss, () => send(URL0, init))).status).toBe(401);

      expect(seen).toHaveLength(1);
      await vi.waitFor(async () => {
        expect((await callTo(isAGBoss, () => send(URL0, init))).status).toBe(200);
      });
      await manager.close();
    },
  );

  it("a call that cannot be signed any more when its repeat leaves is not sent again", async () => {
    let signed = 0;
    // the first request, and the question whether it may be repeated
    const { manager, seen, send } = await server(undefined, () => {
      signed += 1;
      return signed <= 2 ? "signed" : undefined;
    });

    expect((await callTo(true, () => send(URL0, KEYED))).status).toBe(401);
    expect([signed, seen.length]).toEqual([3, 1]);
    await manager.close();
  });

  it("a named, signed call to an AGBoss application is sent again after a 401", async () => {
    const { manager, seen, send } = await server();
    expect((await callTo(true, () => send(URL0, KEYED))).status).toBe(200);
    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it.each([
    ["initialize", { method: "POST", body: `{"jsonrpc":"2.0","id":0,"method":"initialize"}` }],
    ["tools/list", { method: "POST", body: `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` }],
    ["the open of a stream", { method: "GET" }],
  ])("%s is sent again after a 401, to any server", async (_name, init) => {
    const { manager, seen, send } = await server(undefined, null);
    expect((await send(URL0, init)).status).toBe(200);
    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it("a call that fails ends it too, and its failure is the call's", async () => {
    const { manager, seen, send } = await server();
    let late: Promise<Response> | undefined;
    const timeout = new Error("timed out");
    await expect(
      inCall(never, () => {
        late = send(URL0, POST);
        return Promise.reject(timeout);
      }),
    ).rejects.toBe(timeout);
    await late;
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it("a failure that quotes the secret comes without it; a value no header can carry is not sent", async () => {
    const thrown = async (value: string) => {
      const { manager, secrets } = await rotating([["ref", new TestStore(value)]]);
      const live = { headers: declaredHeadersOf({ "x-key": secrets[0] }) };
      const failure = await mcpFetchOf(
        live,
        () => Promise.resolve({}),
        undefined,
      )(URL0, POST).catch((error: unknown) => error);
      await manager.close();
      return String(failure);
    };
    const send = vi.fn((_input: unknown, init: RequestInit) =>
      Promise.reject(new Error(`proxy refused ${String(new Headers(init.headers).get("x-key"))}`)),
    );
    vi.stubGlobal("fetch", send);

    expect(await thrown("k1-long-enough")).toBe("Error: proxy refused [key]");
    expect(await thrown("k1\nBROKEN")).not.toContain("BROKEN");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a secret that cannot be renewed is McpError.Unavailable with its cause; another failure is itself", async () => {
    const gone = new SecretUnavailableError({ message: "gone" });
    const other = new Error("other");
    const failing = (error: Error) =>
      mcpFetchOf(
        {
          get headers(): Record<string, string> {
            throw error;
          },
        },
        () => Promise.resolve({}),
        undefined,
      );

    const failure = await failing(gone)(URL0, POST).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(McpError.Unavailable);
    expect((failure as Error).cause).toBe(gone);
    await expect(failing(other)(URL0, POST)).rejects.toBe(other);
  });
});

describe("#1619: whether a call that was sent again may have run", () => {
  /** Whether the failure of a call that makes one request is told that nothing ran. */
  const provenOf = async (send: () => Promise<Response>): Promise<unknown> =>
    withAnswerWatch(
      true,
      async () => {
        await send();
        throw new Error("the SDK could not read the answer");
      },
      (_error, isNotExecuted) => new Error(String(isNotExecuted)),
    ).catch((error: unknown) => (error as Error).message);
  const CALL = {
    method: "POST",
    body: JSON.stringify({
      ...{ jsonrpc: "2.0", id: 7, method: "tools/call" },
      params: { name: "pay", _meta: { callId: "call-1" } },
    }),
  };
  const unread = () =>
    Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "no" } });

  it("the second request's proof never speaks for the first one, which got a 401", async () => {
    const { manager, send } = await server();
    const seen: number[] = [];
    vi.stubGlobal("fetch", () => {
      seen.push(seen.length);
      return Promise.resolve(seen.length === 1 ? new Response("", { status: 401 }) : unread());
    });

    expect(await provenOf(() => send(URL0, CALL))).toBe("false");
    expect(seen).toHaveLength(2);

    // alone, the same answer proves it
    expect(await provenOf(() => send(URL0, CALL))).toBe("true");
    await manager.close();
  });

  it("headers that cannot be made: nothing was sent", async () => {
    const { manager, seen, send } = await server(() => Promise.reject(new Error("no token")));

    expect(await provenOf(() => send(URL0, CALL))).toBe("true");
    expect(seen).toEqual([]);
    await manager.close();
  });
  it.each([
    [
      "another call's error, which says that it did not run",
      new McpError.Unavailable({ isNotExecuted: true }),
    ],
    ["a plain error", new Error("no token")],
  ])(
    "getHeaders() of the second request fails with %s: the call may have run",
    async (_name, error) => {
      let asked = 0;
      const { manager, seen, send } = await server(() => {
        asked += 1;
        return asked === 1 ? Promise.resolve({}) : Promise.reject(error);
      });
      // as the SDK does with an answer that is none
      const called = async () => {
        const answer = await send(URL0, CALL);
        throw new Error(`HTTP ${String(answer.status)}`);
      };

      const failure = await withAnswerWatch(true, called, (thrown, isNotExecuted) =>
        callFailureOf(thrown, never, isNotExecuted),
      ).catch((thrown: unknown) => thrown);

      expect([seen.length, asked]).toEqual([1, 2]);
      expect(failure).toMatchObject({ message: MAY_HAVE_RUN });
      expect((failure as McpError.Unavailable).isNotExecuted).toBeUndefined();
      await manager.close();
    },
  );

  it("handles missing init (GET), rejects batch with one unnamed call, and treats non-string body as non-call", async () => {
    const headerArgs: unknown[] = [];
    const s1 = await server(undefined, (request) => {
      headerArgs.push(request);
      return "sig";
    });
    let count = 0;
    vi.stubGlobal("fetch", () => {
      count += 1;
      return Promise.resolve(new Response("", { status: count === 1 ? 401 : 200 }));
    });
    await withAnswerWatch(
      true,
      () => s1.send(URL0),
      (e) => e,
    );
    expect(headerArgs[0]).toEqual({ url: URL0, method: "GET", body: undefined });
    expect(count).toBe(2);
    await s1.manager.close();

    const s2 = await server(undefined, () => "sig");
    count = 0;
    vi.stubGlobal("fetch", () => {
      count += 1;
      return Promise.resolve(new Response("", { status: count === 1 ? 401 : 200 }));
    });
    const mixedBatch = {
      method: "POST",
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "a", _meta: { callId: "c1" } },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "b" } },
      ]),
    };
    await withAnswerWatch(
      true,
      () => s2.send(URL0, mixedBatch),
      (e) => e,
    );
    expect(count).toBe(1);
    await s2.manager.close();

    const s3 = await server(undefined, () => "sig");
    count = 0;
    vi.stubGlobal("fetch", () => {
      count += 1;
      return Promise.resolve(new Response("", { status: count === 1 ? 401 : 200 }));
    });
    const nonString = {
      method: "POST",
      body: Object.assign(new Uint8Array([]), {
        toString: () => JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" }),
      }),
    };
    await withAnswerWatch(
      true,
      () => s3.send(URL0, nonString),
      (e) => e,
    );
    expect(count).toBe(2);
    await s3.manager.close();
  });

  it("passes url, defaulted GET method, and body to meshHeader when checking repeat eligibility", async () => {
    const seenRequests: OutboundHttpRequest[] = [];
    const s = await server(undefined, (req) => {
      seenRequests.push(req);
      return "sig";
    });
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "pay", _meta: { callId: "c-9" } },
    });
    let calls = 0;
    vi.stubGlobal("fetch", () => {
      calls += 1;
      return Promise.resolve(new Response("", { status: calls === 1 ? 401 : 200 }));
    });
    await withAnswerWatch(
      true,
      () => s.send(URL0, { body }),
      (e) => e,
    );
    expect(seenRequests[0]).toEqual({ url: URL0, method: "GET", body });
    // seenRequests[1] is the isSigned() check inside mayRepeatMcp after the 401
    expect(seenRequests[1]).toEqual({ url: URL0, method: "GET", body });
    expect(calls).toBe(2);
    await s.manager.close();
  });
});

describe("#1609: a 404 to a request of a session", () => {
  const callOf = (meta: Record<string, string>) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pay", _meta: meta },
    });
  const LISTING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const inSession = { "Mcp-Session-Id": "s-1" };

  /** What a request ends with, inside a call to an AGBoss application, when the server answers `status`. */
  const endOf = async (
    init: RequestInit,
    status = 404,
    answer = new Response("gone", { status }),
  ) => {
    const { manager, send } = await server();
    vi.stubGlobal("fetch", () => Promise.resolve(answer));
    const end = await withAnswerWatch(
      true,
      () => send(URL0, { method: "POST", ...init }),
      (error) => error,
    ).catch((error: unknown) => error);
    await manager.close();
    return end;
  };

  it("loses the session, with the server's words, and says whether the call may be made again", async () => {
    const named = await endOf({ body: callOf({ callId: "c-1" }), headers: inSession });
    const unnamed = await endOf({ body: callOf({}), headers: inSession });

    expect(named).toBeInstanceOf(McpSessionLost);
    expect(named).toMatchObject({
      name: "McpSessionLost",
      message: "the MCP server knows no such session of this caller: gone",
      mayRepeat: true,
    });
    expect(unnamed).toMatchObject({ name: "McpSessionLost", mayRepeat: false });
  });

  it("whose body cannot be read loses it all the same", async () => {
    const broken = new ReadableStream({
      start: (controller) => {
        controller.error(new Error("reset"));
      },
    });
    const end = await endOf(
      { body: callOf({}), headers: inSession },
      404,
      new Response(broken, { status: 404 }),
    );

    expect(end).toMatchObject({
      name: "McpSessionLost",
      message: "the MCP server knows no such session of this caller: ",
    });
  });

  it("is the answer as it is with no session, for a request that is no call, and for another status", async () => {
    const ends = [
      await endOf({ body: callOf({}) }),
      await endOf({ body: LISTING, headers: inSession }),
      await endOf({ body: callOf({}), headers: inSession }, 400),
    ];

    expect(ends.map((end) => (end as Response).status)).toEqual([404, 404, 400]);
  });
});
