/** #1619: the fetch of an MCP HTTP server on its own: what each request carries, and that a call that ended sends nothing more. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { declaredHeadersOf } from "../../src/cloud/live-headers.js";
import { McpError } from "../../src/core/error-families/remote-errors.js";
import { SecretUnavailableError } from "../../src/environments/secret-runtime.js";
import { withAnswerWatch } from "../../src/mesh/remote-answer-watch.js";
import { inCall, mcpFetchOf } from "../../src/tools/mcp/live-fetch.js";
import { rotating, TestStore } from "../environments/support/rotating.js";

const URL0 = "https://mcp.example/mcp";
const POST = { method: "POST", body: "{}" };
const never = new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A server whose key the store holds as `k1` at the start and as `k2` from then on; it admits `k2`. */
async function server(dynamic: () => Promise<Record<string, string>> = () => Promise.resolve({})) {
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
  return { store, manager, seen, send: mcpFetchOf(live, dynamic, undefined) };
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
    expect(seen).toEqual([
      { "x-key": "k1", "x-both": "dynamic-1", accept: "text/event-stream" },
      { "x-key": "k2", "x-both": "dynamic-2", accept: "text/event-stream" },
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

  it("a call with no idempotency key is not sent again after a 401, and says why; the next one has the new credential", async () => {
    const { manager, seen, send } = await server();

    const failure = await inCall(never, () => send(URL0, KEYLESS)).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(McpError.Unavailable);
    expect((failure as Error).message).toMatch(/401.*not sent again.*no idempotency key/);
    expect(seen).toHaveLength(1);
    await vi.waitFor(async () => {
      expect((await send(URL0, KEYLESS)).status).toBe(200);
    });
    await manager.close();
  });

  it.each([
    ["a call with its callId", KEYED, {}],
    ["a call whose key is a header", KEYLESS, { "Idempotency-Key": "key-1" }],
    ["initialize", { method: "POST", body: `{"jsonrpc":"2.0","id":0,"method":"initialize"}` }, {}],
    ["tools/list", { method: "POST", body: `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` }, {}],
    ["the open of a stream", { method: "GET" }, {}],
  ])("%s is sent again after a 401", async (_name, init, headers) => {
    const { manager, seen, send } = await server(() =>
      Promise.resolve(headers as Record<string, string>),
    );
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
      false,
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
});
