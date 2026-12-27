/**
 * #1619: the headers `@A2AAgent` declares are read from the secret at every request, and a 401 of the agent's
 * authentication renews the secret and sends the request once more — the very same message —, never after anything else.
 */
import { describe, expect, it } from "vitest";
import { resolvedAgentOf } from "../../../src/a2a/client/a2a-agent-config.js";
import { cardCacheOf } from "../../../src/a2a/client/a2a-client-cache.js";
import {
  A2ANetworkError,
  A2ANotSentError,
  HttpStatusError,
} from "../../../src/a2a/client/a2a-transport.js";
import { A2APeerKind } from "../../../src/a2a/client/a2a-card.js";
import { A2AClientOperation } from "../../../src/a2a/client/a2a-client-errors.js";
import { isDefiniteSendFailure, watchedSend } from "../../../src/a2a/client/a2a-wire-errors.js";
import { A2AError } from "../../../src/core/error-families/remote-errors.js";
import { AGBossError } from "../../../src/core/errors.js";
import { bearer } from "../../../src/environments/define-env.js";
import { withAnswerWatch } from "../../../src/mesh/remote-answer-watch.js";
import { secret } from "../../../src/environments/secret.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import { signedStep } from "../../helpers/signed-step.js";
import { rotating, TestStore } from "../../environments/support/rotating.js";
import { AGENT_URL, urlOf } from "./support/sdk-agent.js";

const key = secret("A2A_LIVE_KEY");

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
  readonly idempotencyKey?: string;
}

const BODY = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "SendMessage", params: {} });
const POST = { method: "POST", body: BODY };

/** The client's one fetch over a store that holds `k1`; `answer` is the agent, told how many requests came before. */
async function wired(
  answer: (sent: Sent, before: number) => Response | Promise<Response>,
  dynamic: () => Promise<Record<string, string>> = () => Promise.resolve({}),
  value = "k1",
) {
  const store = new TestStore(value);
  const live = await rotating([[key, store]]);
  const seen: Sent[] = [];
  const declared = {
    url: AGENT_URL,
    allowedOrigins: [],
    headers: { authorization: bearer(key), "x-plain": "p" },
  };
  const { fetch: bare } = cardCacheOf({
    agent: "peer",
    contract: { application: "peer-application" },
    resolved: resolvedAgentOf("peer", declared, live.env),
    options: {
      fetcher: async (input, init) => {
        const headers = new Headers(init?.headers);
        const idempotencyKey = headers.get("idempotency-key");
        const sent = {
          url: urlOf(input),
          authorization: headers.get("authorization"),
          body: init?.body,
          ...(idempotencyKey === null ? {} : { idempotencyKey }),
        };
        return answer(sent, seen.push(sent) - 1);
      },
    },
    dynamicHeaders: dynamic,
  });
  const signing = { isOn: true };
  const step = signedStep(signing);
  /** A request of a step's call to an AGBoss agent, which knows a repeated message by its id. */
  const wire: typeof fetch = (input, init) =>
    runInFrame(step, () =>
      withAnswerWatch(
        true,
        () => bare(input, init),
        (error) => error,
      ),
    );
  return { store, seen, wire, bare, step, signing, ...live };
}

const ok = () => Response.json({ jsonrpc: "2.0", id: 7, result: {} });
const denied = () => new Response("denied", { status: 401 });
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1619: no secret in the error of an A2A request", () => {
  it("a network failure that quotes the header comes without it", async () => {
    const { wire, manager } = await wired(
      (sent) => Promise.reject(new Error(`proxy refused ${String(sent.authorization)}`)),
      undefined,
      "k1-long-enough",
    );

    const failure = await failureOf(wire(AGENT_URL, POST));

    expect(failure).toBeInstanceOf(A2ANetworkError);
    expect((failure as Error).cause).toMatchObject({ message: "proxy refused Bearer [key]" });
    await manager.close();
  });

  it("a value no header can carry is not sent, and not quoted", async () => {
    const { seen, wire, manager } = await wired(ok, undefined, "k1\nBROKEN");

    const failure = await failureOf(wire(AGENT_URL, POST));

    expect(failure).toBeInstanceOf(A2ANotSentError);
    expect(String((failure as Error).cause)).not.toContain("BROKEN");
    expect(seen).toEqual([]);
    await manager.close();
  });
});

describe("#1619: an A2A agent's headers are live", () => {
  it("a secret rotated by its interval reaches the next request, with no 401", async () => {
    const { store, seen, wire, clock, manager } = await wired(ok);
    await wire(AGENT_URL, POST);

    store.value = "k2";
    await clock.advance(60_000 as never);
    await wire(AGENT_URL, POST);

    expect(seen.map((one) => one.authorization)).toEqual(["Bearer k1", "Bearer k2"]);
    await manager.close();
  });

  it("a 401 renews the secret and sends the same request once more", async () => {
    const { store, seen, wire, manager } = await wired((sent) =>
      sent.authorization === "Bearer k2" ? ok() : denied(),
    );
    store.value = "k2";

    expect((await wire(AGENT_URL, POST)).ok).toBe(true);

    expect(seen).toEqual([
      { url: AGENT_URL, authorization: "Bearer k1", body: BODY },
      { url: AGENT_URL, authorization: "Bearer k2", body: BODY },
    ]);
    expect(store.asked).toBe(2);
    await manager.close();
  });

  it("two calls refused together share one fetch of the store, and each is sent once more", async () => {
    const { store, seen, wire, manager } = await wired((sent) =>
      sent.authorization === "Bearer k2" ? ok() : denied(),
    );
    store.value = "k2";

    const answers = await Promise.all([wire(AGENT_URL, POST), wire(AGENT_URL, POST)]);

    expect(answers.map((one) => one.ok)).toEqual([true, true]);
    expect(seen).toHaveLength(4);
    expect(store.asked).toBe(2);
    await manager.close();
  });

  it("a refused caller (`a2a.caller-unauthenticated`) is the authentication's refusal: sent once more", async () => {
    const { store, seen, wire, manager } = await wired((sent) =>
      sent.authorization === "Bearer k2"
        ? ok()
        : Response.json({ code: "a2a.caller-unauthenticated", error: "who?" }, { status: 401 }),
    );
    store.value = "k2";

    expect((await wire(AGENT_URL, POST)).ok).toBe(true);

    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it("refused twice: two requests, never a third, and the error is the refusal", async () => {
    const { store, seen, wire, manager } = await wired((_sent, before) => {
      // the store has yet another value by the second refusal
      store.value = `k${String(before + 3)}`;
      return denied();
    });
    store.value = "k2";

    const failure = await failureOf(wire(AGENT_URL, POST));

    expect(failure).toBeInstanceOf(HttpStatusError);
    expect((failure as HttpStatusError).httpStatus).toBe(401);
    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it.each([
    ["the store has the same value", false],
    ["the store is down", true],
  ])("%s: sent once, the refusal is the call's error", async (_name, isDown) => {
    const { store, seen, wire, manager } = await wired(denied);
    store.isDown = isDown;

    expect(await failureOf(wire(AGENT_URL, POST))).toBeInstanceOf(HttpStatusError);

    expect(seen).toHaveLength(1);
    expect(store.asked).toBe(2);
    await manager.close();
  });

  it("a secret refused and not renewed is not sent: the next request never left", async () => {
    const { store, seen, wire, manager } = await wired(denied);
    store.isDown = true;
    await failureOf(wire(AGENT_URL, POST));

    const failure = await failureOf(wire(AGENT_URL, POST));

    expect(failure).toBeInstanceOf(A2ANotSentError);
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it.each<[string, () => Response | Promise<Response>, new (...args: never[]) => Error]>([
    ["a 403", () => new Response("no", { status: 403 }), HttpStatusError],
    ["a 407", () => new Response("no", { status: 407 }), HttpStatusError],
    ["a 503", () => new Response("no", { status: 503 }), HttpStatusError],
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed")), A2ANetworkError],
  ])("%s is never sent again and asks the store nothing", async (_name, answer, type) => {
    const { store, seen, wire, manager } = await wired(answer);
    store.value = "k2";

    expect(await failureOf(wire(AGENT_URL, POST))).toBeInstanceOf(type);

    expect(seen).toHaveLength(1);
    expect(store.asked).toBe(1);
    await manager.close();
  });

  it("the second request dropped: a network failure, for the agent may have it", async () => {
    const { store, seen, wire, manager } = await wired((_sent, before) =>
      before === 0 ? denied() : Promise.reject(new TypeError("fetch failed")),
    );
    store.value = "k2";

    expect(await failureOf(wire(AGENT_URL, POST))).toBeInstanceOf(A2ANetworkError);
    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it("an answer that began is the answer: a stream cut after a 200 is not sent again", async () => {
    const cut = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
          },
          pull(controller) {
            controller.error(new TypeError("terminated"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const { store, seen, wire, manager } = await wired(cut);
    store.value = "k2";

    const response = await wire(AGENT_URL, POST);

    await expect(response.text()).rejects.toThrow("terminated");
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it("a 401 that answers the JSON-RPC message itself came after the authentication: never sent again", async () => {
    const { store, seen, wire, manager, secrets } = await wired(() =>
      Response.json(
        { jsonrpc: "2.0", id: 7, error: { code: -32603, message: "the bank said 401" } },
        { status: 401 },
      ),
    );
    store.value = "k2";

    const answer = await wire(AGENT_URL, POST);

    expect(answer.status).toBe(401);
    expect(await answer.json()).toMatchObject({ error: { code: -32603 } });
    expect(seen).toHaveLength(1);
    // it says nothing sure of the secret: asked for again, and served on
    expect(secrets[0]?.reveal()).toBeDefined();
    await manager.close();
  });

  it("a JSON-RPC refusal of no message (`id: null`) is the authentication's", async () => {
    const { store, seen, wire, manager } = await wired((sent) =>
      sent.authorization === "Bearer k2"
        ? ok()
        : Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } },
            { status: 401 },
          ),
    );
    store.value = "k2";

    expect((await wire(AGENT_URL, POST)).ok).toBe(true);
    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it("a mesh refusal (`mesh.*`) is not the secret's: it is served on while its store is down", async () => {
    const { store, seen, wire, manager, secrets } = await wired(() =>
      Response.json({ code: "mesh.signature-invalid", error: "no" }, { status: 401 }),
    );
    store.isDown = true;

    await failureOf(wire(AGENT_URL, POST));

    expect(seen).toHaveLength(1);
    expect(secrets[0]?.reveal()).toBe("k1");
    await manager.close();
  });

  it("a caller that left while the secret is fetched sends nothing more", async () => {
    const abort = new AbortController();
    const { store, seen, wire, manager } = await wired(denied);
    let open = (): void => undefined;
    store.gate = new Promise((resolve) => {
      open = resolve;
    });
    store.value = "k2";

    const call = failureOf(wire(AGENT_URL, { ...POST, signal: abort.signal }));
    while (store.asked < 2) await new Promise((resolve) => setImmediate(resolve));
    abort.abort(new Error("left"));

    // it ends at once, the store still silent
    expect(await call).toBeInstanceOf(Error);
    open();
    await manager.close();
    expect(seen).toHaveLength(1);
  });

  it("a caller that left while getHeaders() makes the first request's headers sends nothing, whatever its fetcher does", async () => {
    const abort = new AbortController();
    let open = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { seen, wire, manager } = await wired(ok, async () => {
      await slow;
      return {};
    });

    const call = failureOf(wire(AGENT_URL, { ...POST, signal: abort.signal }));
    const left = new Error("left");
    abort.abort(left);
    open();

    expect(await call).toBe(left);
    expect(seen).toEqual([]);
    await manager.close();
  });

  it("a caller that left while getHeaders() makes the second request's headers sends nothing more", async () => {
    const abort = new AbortController();
    let asked = 0;
    const { store, seen, wire, manager } = await wired(denied, () => {
      asked += 1;
      return asked === 1 ? Promise.resolve({}) : new Promise(() => undefined);
    });
    store.value = "k2";

    const call = failureOf(wire(AGENT_URL, { ...POST, signal: abort.signal }));
    while (asked < 2) await new Promise((resolve) => setImmediate(resolve));
    abort.abort(new Error("left"));

    // it ends at once, getHeaders() still silent
    expect(await call).toBeInstanceOf(HttpStatusError);
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it("getHeaders() that fails for the second request: the first one went out, so the refusal is the error, never `not sent`", async () => {
    let asked = 0;
    const { store, seen, wire, manager } = await wired(denied, () => {
      asked += 1;
      return asked === 1 ? Promise.resolve({}) : Promise.reject(new Error("no token"));
    });
    store.value = "k2";

    const failure = await failureOf(wire(AGENT_URL, POST));

    expect(asked).toBe(2);
    expect(failure).toBeInstanceOf(HttpStatusError);
    expect(failure).toMatchObject({ httpStatus: 401 });
    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it("a message whose step stops signing while its second request is made ready is not sent again", async () => {
    let asked = 0;
    const { store, seen, wire, signing, manager } = await wired(denied, () => {
      asked += 1;
      signing.isOn = asked === 1;
      return Promise.resolve({});
    });
    store.value = "k2";

    expect(await failureOf(wire(AGENT_URL, POST))).toBeInstanceOf(HttpStatusError);
    expect([asked, seen.length]).toEqual([2, 1]);
    await manager.close();
  });

  it("a safe read whose step stops signing while its second request is made ready is not sent again", async () => {
    let asked = 0;
    const { store, seen, wire, signing, manager } = await wired(denied, () => {
      asked += 1;
      signing.isOn = asked === 1;
      return Promise.resolve({});
    });
    store.value = "k2";
    const getTask = {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "GetTask", params: { id: "t-1" } }),
    };

    expect(await failureOf(wire(AGENT_URL, getTask))).toBeInstanceOf(HttpStatusError);
    expect([asked, seen.length]).toEqual([2, 1]);
    await manager.close();
  });

  it("a refused caller stays one when the second request's headers fail", async () => {
    let asked = 0;
    const refusal = () => Response.json({ code: "a2a.caller-unauthenticated" }, { status: 401 });
    const { store, wire, manager } = await wired(refusal, () => {
      asked += 1;
      return asked === 1 ? Promise.resolve({}) : Promise.reject(new Error("no token"));
    });
    store.value = "k2";

    expect(await failureOf(wire(AGENT_URL, POST))).toBeInstanceOf(A2AError.CallerRejected);
    await manager.close();
  });

  const notSent = () =>
    new A2AError.Unavailable({
      ...{ agent: "peer", operation: A2AClientOperation.SendMessage },
      sent: false,
    });
  it.each([
    ["says that it did not send it", notSent],
    ["fails", () => new TypeError("fetch failed")],
  ])(
    "the client's fetcher %s, of the second request: the message may have run",
    async (_name, error) => {
      const { store, seen, bare, step, manager } = await wired((_sent, before) =>
        before === 0 ? denied() : Promise.reject(error()),
      );
      store.value = "k2";
      const { signal } = new AbortController();
      const call = { agent: "peer", peer: { kind: A2APeerKind.AGBoss }, signal };

      const failure = await failureOf(
        runInFrame(step, () => watchedSend(call, () => bare(AGENT_URL, POST))),
      );

      expect(seen).toHaveLength(2);
      expect(failure).toBeInstanceOf(AGBossError);
      expect(isDefiniteSendFailure(failure)).toBe(false);
      await manager.close();
    },
  );

  const send = (method: string) => ({
    ...POST,
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method }),
  });
  const REST = `${new URL(AGENT_URL).origin}/v1`;
  it.each<[string, string, RequestInit]>([
    ["SendMessage", AGENT_URL, send("SendMessage")],
    ["SendStreamingMessage", AGENT_URL, send("SendStreamingMessage")],
    ["message/send", AGENT_URL, send("message/send")],
    ["message/stream", AGENT_URL, send("message/stream")],
    ["POST /message:send", `${REST}/message:send`, { method: "POST", body: "{}" }],
    ["POST /message:stream", `${REST}/message:stream`, { method: "POST", body: "{}" }],
  ])(
    "%s to another agent goes out once: a 401 does not prove that it did nothing",
    async (_name, url, init) => {
      const { store, seen, bare, wire, manager } = await wired(denied);
      store.value = "k2";
      const toOther = withAnswerWatch(
        false,
        () => bare(url, init),
        (error) => error,
      );

      expect(await failureOf(toOther)).toBeInstanceOf(HttpStatusError);
      expect(seen).toHaveLength(1);
      // the next one has the new credential
      await failureOf(wire(url, init));
      expect(seen[1]?.authorization).toBe("Bearer k2");
      await manager.close();
    },
  );

  it.each<[string, RequestInit | undefined]>([
    ["the card", undefined],
    ["GetTask", send("GetTask")],
    ["CancelTask", send("CancelTask")],
  ])("%s is asked again of any agent", async (_name, init) => {
    const { store, seen, bare, manager } = await wired((sent) =>
      sent.authorization === "Bearer k2" ? ok() : denied(),
    );
    store.value = "k2";

    expect((await bare(AGENT_URL, init)).ok).toBe(true);
    expect(seen).toHaveLength(2);
    await manager.close();
  });

  it("the second request keeps the idempotency key getHeaders() made for the first", async () => {
    let made = 0;
    const { store, seen, wire, manager } = await wired(
      (sent) => (sent.authorization === "Bearer k2" ? ok() : denied()),
      () => {
        made += 1;
        return Promise.resolve({ "Idempotency-Key": `key-${String(made)}` });
      },
    );
    store.value = "k2";

    await wire(AGENT_URL, POST);

    expect(seen.map((one) => one.idempotencyKey)).toEqual(["key-1", "key-1"]);
    await manager.close();
  });

  it("a body that can be read once is sent once", async () => {
    const { store, seen, bare, manager } = await wired(denied);
    store.value = "k2";
    const body = new Blob(["{}"]).stream();

    // a cancel, which may be asked again: only its body forbids it
    const cancel = `${AGENT_URL}/tasks/t-1:cancel`;
    await failureOf(bare(cancel, { method: "POST", body, duplex: "half" }));

    expect(seen).toHaveLength(1);
    await manager.close();
  });

  it("getHeaders() that gives the credential itself: the declared secret, never sent, hears nothing", async () => {
    const { store, seen, wire, manager } = await wired(
      denied,
      () => Promise.resolve({ Authorization: "Bearer fresh" }),
      // too long to be found in the signature by chance
      "k1-long-enough",
    );
    store.value = "k2";

    await failureOf(wire(AGENT_URL, POST));

    expect(seen.map((one) => one.authorization)).toEqual(["Bearer fresh"]);
    expect(store.asked).toBe(1);
    await manager.close();
  });

  it("an error answer that echoes the credential reaches the client without it", async () => {
    const echo = (sent: Sent) =>
      Response.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: `bad ${String(sent.authorization)}` },
        },
        { status: 401, headers: { "x-echo": String(sent.authorization) } },
      );
    const { store, wire, manager } = await wired(echo);
    store.value = "rotated-secret-2";

    const answer = await wire(AGENT_URL, POST);

    const text = `${await answer.text()} ${String(answer.headers.get("x-echo"))}`;
    expect(text).toContain("[key]");
    expect(text).not.toContain("rotated-secret-2");
    await manager.close();
  });

  it("a refused caller's error carries no secret", async () => {
    const { wire, manager } = await wired(() =>
      Response.json({ code: "a2a.caller-forbidden", error: "k1" }, { status: 403 }),
    );
    expect(await failureOf(wire(AGENT_URL, POST))).toBeInstanceOf(A2AError.CallerRejected);
    await manager.close();
  });
});
