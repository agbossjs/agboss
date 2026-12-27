/**
 * #1619: the verdict on an answer reaches the error of the call it answers — of that call only — and
 * the fetch hands every answer on as it was.
 */
import { describe, expect, it } from "vitest";
import { originPolicyOf } from "../../src/a2a/client/a2a-origins.js";
import { wireFetchOf } from "../../src/a2a/client/a2a-transport.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { signedStep } from "../helpers/signed-step.js";
import {
  isJsonRpcBody,
  judgedAnswer,
  preparedApart,
  withAnswerWatch,
} from "../../src/mesh/remote-answer-watch.js";

const REQUEST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" });
const refusal = (): Response =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "no" } });

/** The verdict a call that makes `requests` and then fails is told. */
async function verdictOf(requests: () => Promise<unknown>, isAGBossPeer = false): Promise<boolean> {
  const failure = withAnswerWatch(
    isAGBossPeer,
    async () => {
      await requests();
      throw new Error("failed");
    },
    (_error, isNotExecuted) => new Error(String(isNotExecuted)),
  );
  return (await failure.catch((error: unknown) => (error as Error).message)) === "true";
}

const mcp = (body: unknown = REQUEST) => ({
  binding: "mcp" as const,
  body,
  prepare: () => Promise.resolve(),
  isOwnFetch: false,
});
const asked = (answer: () => Response, request = mcp()): Promise<Response> =>
  judgedAnswer(request, () => Promise.resolve(answer()));

/** A request whose headers cannot be made. */
const noToken = () =>
  judgedAnswer({ ...mcp(), prepare: () => Promise.reject(new Error("no token")) }, () =>
    Promise.resolve(refusal()),
  ).catch(() => undefined);

describe("#1619: the watch of a call's answer", () => {
  it("tells the call's failure what its answer proved", async () => {
    expect(await verdictOf(() => asked(refusal))).toBe(true);
    expect(await verdictOf(() => asked(() => new Response(null, { status: 401 })))).toBe(false);
    expect(await verdictOf(() => Promise.resolve())).toBe(false);
  });

  it("gives a call that did not fail its value", async () => {
    await expect(
      withAnswerWatch(
        false,
        () => Promise.resolve(3),
        () => new Error("x"),
      ),
    ).resolves.toBe(3);
  });

  it("of several requests every one must be proven: a refusal never speaks for one with no answer", async () => {
    const lost = () =>
      judgedAnswer(mcp(), () => Promise.reject(new TypeError("reset"))).catch(() => undefined);
    const both = (first: () => Promise<unknown>, second: () => Promise<unknown>) =>
      verdictOf(async () => {
        await first();
        await second();
      });
    expect(await both(() => asked(refusal), lost)).toBe(false);
    expect(await both(lost, () => asked(refusal))).toBe(false);
    expect(
      await both(
        () => asked(refusal),
        () => asked(refusal),
      ),
    ).toBe(true);
  });

  it("a call given up on while its request is in flight: the failed notice of it is no proof", async () => {
    const inFlight = async (): Promise<void> => {
      // never answered: the call ends without it, as the SDK's own timeout does
      void judgedAnswer(mcp(), () => new Promise<Response>(() => undefined));
      await noToken();
    };
    expect(await verdictOf(inFlight)).toBe(false);
    // nor while the request still waits for its own headers: it may yet leave
    const waiting = async (): Promise<void> => {
      const prepare = () => new Promise<void>(() => undefined);
      void judgedAnswer({ ...mcp(), prepare }, () => Promise.resolve(refusal()));
      await noToken();
    };
    expect(await verdictOf(waiting)).toBe(false);
  });

  it("headers made apart from the request: never sent when they fail, no proof while they are made or once they are there", async () => {
    const noHeaders = () =>
      preparedApart(() => Promise.reject(new Error("no token"))).catch(() => undefined);
    expect(await verdictOf(noHeaders)).toBe(true);
    expect(await verdictOf(() => preparedApart(() => Promise.resolve()))).toBe(false);
    const waiting = async (): Promise<void> => {
      void preparedApart(() => new Promise<void>(() => undefined));
      await noHeaders();
    };
    expect(await verdictOf(waiting)).toBe(false);
    const madeThenRefused = async (): Promise<void> => {
      await preparedApart(() => Promise.resolve());
      await asked(refusal);
    };
    expect(await verdictOf(madeThenRefused)).toBe(true);
    // with no call watched there is nothing to tell
    await expect(preparedApart(() => Promise.resolve(3))).resolves.toBe(3);
  });

  it("calls made at once keep their own verdicts", async () => {
    const [first, second] = await Promise.all([
      verdictOf(() => asked(refusal)),
      verdictOf(() => asked(() => new Response("busy", { status: 503 }))),
    ]);
    expect([first, second]).toEqual([true, false]);
  });

  it("reads the body as JSON only when it says it is, and never as a stream", async () => {
    const text = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    const typed = (type: string) => () => new Response(text, { headers: { "content-type": type } });
    expect(await verdictOf(() => asked(typed("application/json; charset=utf-8")))).toBe(true);
    expect(await verdictOf(() => asked(typed("application/a2a+json")))).toBe(true);
    expect(await verdictOf(() => asked(typed("text/html")))).toBe(false);
    expect(await verdictOf(() => asked(typed("text/html; as=json")))).toBe(false);
    expect(await verdictOf(() => asked(typed("text/event-stream")))).toBe(false);
    expect(await verdictOf(() => asked(() => new Response("{", { status: 400 })))).toBe(false);
  });

  it("a request whose id cannot be read is answered by nothing", async () => {
    for (const body of ["{", "null", "{}", new Uint8Array(2), null])
      expect(await verdictOf(() => asked(refusal, mcp(body)))).toBe(false);
  });

  it("hands the answer on unread, watched or not", async () => {
    const watched = await withAnswerWatch(
      false,
      () => asked(refusal),
      () => new Error("x"),
    );
    expect(await watched.json()).toMatchObject({ error: { code: -32700 } });
    expect(await (await asked(refusal)).json()).toMatchObject({ error: { code: -32700 } });
  });

  it("a request whose headers cannot be made was never sent", async () => {
    expect(await verdictOf(noToken)).toBe(true);
  });

  it("an answer a redirect led to is no proof: the request that was redirected may have been carried out", async () => {
    const redirected = (): Response =>
      Object.defineProperty(refusal(), "redirected", { value: true });
    expect(await verdictOf(() => asked(redirected))).toBe(false);
  });

  it("isJsonRpcBody rejects non-strings, null, and non-jsonrpc objects", () => {
    expect(isJsonRpcBody('{"jsonrpc":"2.0"}')).toBe(true);
    expect(isJsonRpcBody("null")).toBe(false);
    expect(isJsonRpcBody(123)).toBe(false);
    expect(isJsonRpcBody({ toString: () => '{"jsonrpc":"2.0"}' })).toBe(false);
  });

  it("judgedAnswer skips cloning/proving when unwatched and rethrows prepare failures when watched", async () => {
    const res = new Response('{"jsonrpc":"2.0","id":null,"error":{"code":-32700}}', {
      headers: { "content-type": "application/json" },
    });
    await res.text(); // consumed body: cloning outside watch would throw
    await expect(judgedAnswer(mcp(), () => Promise.resolve(res))).resolves.toBe(res);

    const prepErr = new Error("prep boom");
    const caught = await withAnswerWatch(
      false,
      () =>
        judgedAnswer({ ...mcp(), prepare: () => Promise.reject(prepErr) }, () =>
          Promise.resolve(refusal()),
        ),
      (e, proven) => ({ e, proven }),
    ).catch((x: unknown) => x);
    expect(caught).toEqual({ e: prepErr, proven: true });
  });

  it("handles leading-whitespace event-stream headers as streams and ignores embedded tokens", async () => {
    const sse = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    expect(
      await verdictOf(() =>
        asked(() => new Response(sse, { headers: { "content-type": "  text/event-stream" } })),
      ),
    ).toBe(false);
    expect(
      await verdictOf(() =>
        asked(
          () =>
            new Response(sse, {
              headers: { "content-type": "application/json; note=text/event-stream" },
            }),
        ),
      ),
    ).toBe(true);
  });
});

describe("#1843: a listener's own refusal goes through the same decision", () => {
  const send = (url: string, init: RequestInit) => {
    const wire = wireFetchOf(
      () =>
        Promise.resolve(
          Response.json({ code: "a2a.body-too-large", error: "too large" }, { status: 413 }),
        ),
      () => Promise.resolve({}),
      originPolicyOf("a", "https://agent.example/a2a"),
      undefined,
      "peer-application",
    );
    return runInFrame(signedStep(), () => wire(url, init)).catch(() => undefined);
  };

  it.each([
    ["JSON-RPC", "https://agent.example/a2a", REQUEST],
    ["HTTP+JSON", "https://agent.example/a2a/message:send", "{}"],
  ])("A2A over %s: a proof from an AGBoss agent only", async (_name, url, body) => {
    const tooLarge = () => send(url, { method: "POST", body });
    expect(await verdictOf(tooLarge, true)).toBe(true);
    expect(await verdictOf(tooLarge, false)).toBe(false);
  });

  it("handles JSON null request body and distinguishes anchored event-stream content-types", async () => {
    // Returning the response directly ensures requestIdOf(null) returns undefined instead of throwing
    // TypeError (verdictOf would catch a TypeError and mask it as false).
    const nullRes = await withAnswerWatch(
      false,
      () => asked(refusal, mcp("null")),
      () => new Error("unused"),
    );
    expect(nullRes).toBeInstanceOf(Response);

    const sseBody = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    expect(
      await verdictOf(() =>
        asked(
          () => new Response(sseBody, { headers: { "content-type": "text/event-stream+json" } }),
        ),
      ),
    ).toBe(false);
    expect(
      await verdictOf(() =>
        asked(
          () => new Response(sseBody, { headers: { "content-type": "x-text/event-stream+json" } }),
        ),
      ),
    ).toBe(true);
  });
});
