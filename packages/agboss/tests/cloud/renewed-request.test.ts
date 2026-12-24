/**
 * #1619: the one rule of an outbound call whose credential rotates — a 401 of the server's authentication, a value the store has
 * changed, a body that can be sent again, a caller still there: then the same request once more, and never otherwise.
 */
import { describe, expect, it, vi } from "vitest";
import {
  renewedOnce,
  type ReadyRequest,
  type RequestRules,
} from "../../src/cloud/renewed-request.js";
import type { SentSecret } from "../../src/models/secret-refusals.js";
import { rotating, TestStore } from "../environments/support/rotating.js";

/** A request that may be sent again. */
const once = (ready: ReadyRequest, signal?: AbortSignal, rules: Partial<RequestRules> = {}) =>
  renewedOnce(ready, signal, { mayRepeat: () => true, ...rules });

type Answer = () => Response | Promise<Response>;

const json = (body: unknown, status = 401, type = "application/json"): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
const text = (body: string, type = "text/plain"): Response =>
  new Response(body, { status: 401, headers: { "content-type": type } });
/** A server's answer to the message 7, and one to no message. */
const RPC = `{"jsonrpc":"2.0","id":7,"error":{"code":-32001,"message":"upstream"}}`;
const RPC_OF_NONE = `{"jsonrpc":"2.0","id":null,"error":{}}`;
const EVENTS = "text/event-stream; charset=utf-8";
const denied: Answer = () => new Response("denied", { status: 401 });
const ok: Answer = () => new Response("ok");

/** Calls whose requests carry a secret the store has as `old-value`, and `new-value` from then on; `answers` in their order. */
async function calling(answers: readonly Answer[], body?: RequestInit["body"]) {
  const store = new TestStore("old-value");
  const { manager, secrets, clock } = await rotating([["ref", store]]);
  store.value = "new-value";
  const [secret] = secrets;
  if (secret === undefined) throw new Error("no secret");
  const carried: string[] = [];
  const attempt = async () => {
    const value = secret.reveal();
    const sent: SentSecret[] = [{ secret, value, isHeader: false }];
    const init: RequestInit = {
      method: "POST",
      headers: { "x-key": value },
      ...(body === undefined ? {} : { body }),
    };
    const answer = answers[carried.push(value) - 1];
    if (answer === undefined) throw new Error("one request too many");
    return { response: await answer(), init, sent };
  };
  /** The request of `attempt`, whose headers are ready at once. */
  const ready = () => Promise.resolve(attempt);
  return { store, manager, clock, secret, carried, attempt, ready };
}

describe("#1619: a refused request is sent once more", () => {
  it.each<[string, Answer]>([
    ["a text", denied],
    ["no body", () => new Response(null, { status: 401 })],
    [
      "an empty JSON body",
      () => new Response(" ", { status: 401, headers: { "content-type": "application/json" } }),
    ],
    ["an OAuth error", () => json({ error: "invalid_token" })],
    ["a problem document", () => json({ title: "no" }, 401, "application/problem+json")],
    ["a JSON text", () => json("no")],
    ["a refused caller", () => json({ code: "a2a.caller-unauthenticated" })],
    ["a JSON-RPC error of no message", () => json({ jsonrpc: "2.0", id: null, error: {} })],
    ["a JSON-RPC error with no id", () => json({ jsonrpc: "2.0", error: {} })],
    ["a JSON-RPC error of no message and no JSON type", () => text(RPC_OF_NONE)],
    ["a list of errors that answer no message", () => json([{ error: "no" }, "no"])],
    ["a page", () => text("<p>data: none</p>", "text/html")],
  ])("after a 401 with %s", async (_name, refusal) => {
    const { store, manager, carried, ready } = await calling([refusal, ok]);

    expect(await (await once(ready)).text()).toBe("ok");

    expect(carried).toEqual(["old-value", "new-value"]);
    expect(store.asked).toBe(2);
    await manager.close();
  });

  it.each<[string, RequestInit["body"]]>([
    ["a text", "{}"],
    ["bytes", new Uint8Array([1])],
    ["null", null],
  ])("when its body is %s", async (_name, body) => {
    const { manager, carried, ready } = await calling([denied, ok], body);
    expect((await once(ready)).ok).toBe(true);
    expect(carried).toHaveLength(2);
    await manager.close();
  });
});

describe("#1619: a request is never sent again", () => {
  it.each<[string, Answer]>([
    ["a 401 that answers the message", () => json({ jsonrpc: "2.0", id: 1, error: {} })],
    [
      "a 401 that answers a message whose id is 0",
      () => json({ jsonrpc: "2.0", id: 0, error: {} }),
    ],
    ["a 401 that answers it as an event stream", () => text(`data: ${RPC}\n\n`, EVENTS)],
    ["a 401 that is an event stream, whatever it says", () => text("", EVENTS)],
    ["a 401 that answers it as events of no type", () => text(`event: message\ndata: ${RPC}\n\n`)],
    ["a 401 that answers it as events after a comment", () => text(`: hi\r\ndata:${RPC}\r\n\r\n`)],
    ["a 401 that answers it in a batch", () => json([JSON.parse(RPC_OF_NONE), JSON.parse(RPC)])],
    ["a 401 that answers it as JSON of no JSON type", () => text(RPC)],
    [
      "a 401 that answers it as lines of JSON",
      () => text(`${RPC}\n${RPC}`, "application/x-ndjson"),
    ],
    ["a 401 that answers it as a list cut short", () => text(` [${RPC}`)],
    ["a 401 with a text too long to be a refusal's", () => text("x".repeat(16_385))],
    ["a 401 of the mesh", () => json({ code: "mesh.signature-invalid" })],
    [
      "a 401 whose JSON does not parse",
      () => new Response("{", { status: 401, headers: { "content-type": "application/json" } }),
    ],
    [
      "a 401 with a JSON body too long to be a refusal's",
      () => json({ error: "x".repeat(16_384) }),
    ],
  ])("%s: the secret is asked for again and served on", async (_name, refusal) => {
    const { store, manager, secret, carried, ready } = await calling([refusal]);
    store.isDown = true;

    expect((await once(ready)).status).toBe(401);
    await manager.close();

    expect(carried).toHaveLength(1);
    expect(store.asked).toBe(2);
    expect(secret.reveal()).toBe("old-value");
  });

  it.each([400, 403, 407, 408, 429, 500, 503])("after a %i", async (status) => {
    const { store, manager, ready } = await calling([() => new Response("no", { status })]);
    expect((await once(ready)).status).toBe(status);
    expect(store.asked).toBe(1);
    await manager.close();
  });

  it("after a failure of the request: it is the call's", async () => {
    const dropped = new TypeError("fetch failed");
    const { store, manager, ready } = await calling([() => Promise.reject(dropped)]);
    await expect(once(ready)).rejects.toBe(dropped);
    expect(store.asked).toBe(1);
    await manager.close();
  });

  it("a second time: the second refusal is the answer", async () => {
    const { store, manager, carried, ready } = await calling([
      denied,
      () => {
        store.value = "a third";
        return new Response("still", { status: 401 });
      },
    ]);
    expect(await (await once(ready)).text()).toBe("still");
    expect(carried).toEqual(["old-value", "new-value"]);
    await manager.close();
  });

  it("when the store has the same value, or is down", async () => {
    for (const isDown of [false, true]) {
      const { store, manager, carried, ready } = await calling([denied]);
      store.value = "old-value";
      store.isDown = isDown;
      expect(await (await once(ready)).text()).toBe("denied");
      expect(carried).toHaveLength(1);
      expect(store.asked).toBe(2);
      await manager.close();
    }
  });

  it("when its body is a stream, read once", async () => {
    const { manager, carried, ready } = await calling([denied], new Blob(["x"]).stream());
    expect((await once(ready)).status).toBe(401);
    expect(carried).toHaveLength(1);
    await manager.close();
  });

  it("when it carried no secret: the store is not asked", async () => {
    const { store, manager, attempt } = await calling([denied]);
    const without = async () => ({
      ...(await attempt()),
      init: { headers: { "x-key": "another" } },
    });
    expect((await once(() => Promise.resolve(without))).status).toBe(401);
    expect(store.asked).toBe(1);
    await manager.close();
  });

  it("once the caller has left, before the refusal or while the secret is fetched", async () => {
    const early = await calling([denied]);
    expect((await once(early.ready, AbortSignal.abort())).status).toBe(401);
    expect(early.carried).toHaveLength(1);
    await early.manager.close();

    const { store, manager, carried, ready } = await calling([denied]);
    let open = (): void => undefined;
    store.gate = new Promise((resolve) => {
      open = resolve;
    });
    const caller = new AbortController();
    const call = once(ready, caller.signal);
    while (store.asked < 2) await new Promise((resolve) => setImmediate(resolve));
    caller.abort();
    // the store is still silent: the caller does not wait for it
    expect((await call).status).toBe(401);
    open();
    await manager.close();
    expect(carried).toHaveLength(1);
  });

  it("when the caller leaves in the moment the value changes", async () => {
    const { store, manager, carried, ready } = await calling([denied]);
    const caller = new AbortController();
    store.gate = Promise.resolve().then(() => {
      caller.abort();
    });
    expect((await once(ready, caller.signal)).status).toBe(401);
    expect(carried).toHaveLength(1);
    await manager.close();
  });
});

describe("#1619: whose refusal it is", () => {
  it("a header secret beside an Authorization of another is not condemned: served on while its store is down", async () => {
    const { store, manager, secret, attempt } = await calling([denied, denied]);
    let made = 0;
    const beside = async () => {
      made += 1;
      const { init, response } = await attempt();
      const value = secret.reveal();
      const headers = { "x-key": value, authorization: "Bearer other" };
      return { response, init: { ...init, headers }, sent: [{ secret, value, isHeader: true }] };
    };
    store.isDown = true;
    expect((await once(() => Promise.resolve(beside))).status).toBe(401);
    expect(secret.reveal()).toBe("old-value");
    expect(made).toBe(1);
    await manager.close();
  });

  it("a header secret with no Authorization beside it is the credential: withheld until the store answers", async () => {
    const { store, manager, secret, attempt } = await calling([denied]);
    store.isDown = true;
    const asHeader = async () => {
      const made = await attempt();
      return { ...made, sent: made.sent.map((one) => ({ ...one, isHeader: true })) };
    };
    expect((await once(() => Promise.resolve(asHeader))).status).toBe(401);
    expect(() => secret.reveal()).toThrow();
    await manager.close();
  });
});

describe("#1619: what comes back", () => {
  it("an error answer to the second request shows neither value", async () => {
    const { manager, ready } = await calling([
      denied,
      () => new Response("old-value new-value", { status: 401 }),
    ]);
    expect(await (await once(ready)).text()).toBe("[key] [key]");
    await manager.close();
  });

  it("a refusal whose body does not end proves nothing: waited for until the caller leaves, and not sent again", async () => {
    let started = (): void => undefined;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        started();
        controller.enqueue(new TextEncoder().encode("no"));
        return new Promise(() => undefined);
      },
    });
    const { manager, carried, ready } = await calling([
      () => new Response(endless, { status: 401 }),
    ]);
    const caller = new AbortController();
    const call = once(ready, caller.signal);
    await reading;
    caller.abort();
    expect((await call).status).toBe(401);
    expect(carried).toHaveLength(1);
    await manager.close();
  });

  it.each<[string, Answer]>([
    ["a text that begins with a bracket", () => text("[denied] no such key")],
    ["JSON that is cut", () => text(`{"error":`, "application/json")],
    [
      "a body whose connection drops",
      () =>
        new Response(
          new ReadableStream({
            pull: (controller) => {
              controller.error(new Error("reset"));
            },
          }),
          { status: 401 },
        ),
    ],
  ])(
    "a refusal that arrives after the end of the call, with %s, is no unhandled rejection",
    async (_name, refusal) => {
      const caller = new AbortController();
      const { manager, carried, ready } = await calling([
        () => {
          caller.abort();
          return refusal();
        },
      ]);
      const unhandled: unknown[] = [];
      const note = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", note);
      try {
        expect((await once(ready, caller.signal)).status).toBe(401);
        // what fails late has failed by then: every step of the body is a microtask
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off("unhandledRejection", note);
      }
      expect(unhandled).toEqual([]);
      expect(carried).toEqual(["old-value"]);
      await manager.close();
    },
  );

  it("a second request that cannot be made ready: the refusal is the answer, never an error that says nothing was sent", async () => {
    const { manager, carried, attempt } = await calling([denied]);
    const failure = new Error("no token");
    let made = 0;
    const ready = () => {
      made += 1;
      return made === 1 ? Promise.resolve(attempt) : Promise.reject(failure);
    };
    expect((await once(ready, new AbortController().signal)).status).toBe(401);
    expect(made).toBe(2);
    expect(carried).toHaveLength(1);
    await manager.close();
  });

  it("a second request that never left: the refusal is the answer; one that may have left fails the call", async () => {
    const unsent = new Error("not sent");
    const isUnsent = (error: unknown) => error === unsent;
    const never = await calling([denied, () => Promise.reject(unsent)]);
    expect((await once(never.ready, undefined, { isUnsent })).status).toBe(401);
    expect(never.carried).toHaveLength(2);
    await never.manager.close();

    const dropped = new Error("dropped");
    const maybe = await calling([denied, () => Promise.reject(dropped)]);
    await expect(once(maybe.ready, undefined, { isUnsent })).rejects.toBe(dropped);
    await maybe.manager.close();

    // the first request's own "not sent" is the call's
    const first = await calling([() => Promise.reject(unsent)]);
    await expect(once(first.ready, undefined, { isUnsent })).rejects.toBe(unsent);
    await first.manager.close();
  });

  it("one that may not be repeated is sent once, and the store is asked for the next one's secret", async () => {
    const { store, secret, manager, carried, ready } = await calling([denied]);

    expect((await once(ready, undefined, { mayRepeat: () => false })).status).toBe(401);

    await vi.waitFor(() => {
      expect(secret.reveal()).toBe("new-value");
    });
    expect(store.asked).toBe(2);
    expect(carried).toEqual(["old-value"]);
    await manager.close();
  });

  it("the caller leaves in the moment the second request is ready: it is not sent", async () => {
    const { manager, carried, attempt } = await calling([denied]);
    const caller = new AbortController();
    let made = 0;
    const ready = () => {
      made += 1;
      if (made === 2)
        queueMicrotask(() => {
          caller.abort();
        });
      return Promise.resolve(attempt);
    };
    expect((await once(ready, caller.signal)).status).toBe(401);
    expect([made, carried.length]).toEqual([2, 1]);
    await manager.close();
  });

  it("a refusal that comes while a refresh is in flight waits for the fetch that follows it", async () => {
    const { store, manager, clock, carried, ready } = await calling([denied, ok]);
    // the scheduled refresh asked before the rotation: what it brings is the refused value
    store.value = "old-value";
    let open = (): void => undefined;
    store.gate = new Promise((resolve) => {
      open = resolve;
    });
    await clock.advance(60_000 as never);
    expect(store.asked).toBe(2);
    store.value = "new-value";

    const call = once(ready);
    await new Promise((resolve) => setImmediate(resolve));
    open();

    expect((await call).ok).toBe(true);
    expect(carried).toEqual(["old-value", "new-value"]);
    expect(store.asked).toBe(3);
    await manager.close();
  });
});
