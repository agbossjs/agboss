/**
 * #1619: the verdict on an answer reaches the error of the call it answers — of that call only — and
 * the fetch hands every answer on as it was.
 */
import { describe, expect, it } from "vitest";
import { originPolicyOf } from "../../src/a2a/client/a2a-origins.js";
import { wireFetchOf } from "../../src/a2a/client/a2a-transport.js";
import { judgedAnswer, withAnswerWatch } from "../../src/mesh/remote-answer-watch.js";

const REQUEST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" });
const refusal = (): Response =>
  Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "no" } });

/** The verdict a call that makes `requests` and then fails is told. */
async function verdictOf(requests: () => Promise<unknown>): Promise<boolean> {
  const failure = withAnswerWatch(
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

  it("calls made at once keep their own verdicts", async () => {
    const [first, second] = await Promise.all([
      verdictOf(() => asked(refusal)),
      verdictOf(() => asked(() => new Response("busy", { status: 503 }))),
    ]);
    expect([first, second]).toEqual([true, false]);
  });

  it("reads the body as JSON only when it says it is, and never as a stream", async () => {
    const text = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602 } });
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
      () => asked(refusal),
      () => new Error("x"),
    );
    expect(await watched.json()).toMatchObject({ error: { code: -32602 } });
    expect(await (await asked(refusal)).json()).toMatchObject({ error: { code: -32602 } });
  });

  it("a request whose headers cannot be made was never sent", async () => {
    expect(await verdictOf(noToken)).toBe(true);
  });
});

describe("#1619: A2A's HTTP+JSON binding goes through the same decision", () => {
  const send = (domain: string) =>
    wireFetchOf(
      () =>
        Promise.resolve(
          Response.json(
            {
              error: {
                code: 400,
                status: "INVALID_ARGUMENT",
                message: "x",
                details: [
                  {
                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                    reason: "INVALID_PARAMS",
                    domain,
                  },
                ],
              },
            },
            { status: 400 },
          ),
        ),
      () => Promise.resolve({}),
      originPolicyOf("a", "https://agent.example/a2a"),
    )("https://agent.example/a2a/message:send", { method: "POST", body: "{}" });

  it("the protocol's own ErrorInfo is a proof, another API's is not", async () => {
    expect(await verdictOf(() => send("a2a-protocol.org"))).toBe(true);
    expect(await verdictOf(() => send("gateway.example"))).toBe(false);
  });
});
