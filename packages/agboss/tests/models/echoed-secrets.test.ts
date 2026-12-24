/**
 * #1619: what an answer shows of the secrets its request carried — nothing, however they overlap, hold one another or are cut by
 * the chunks they come in — and what is kept: the model's words, the error's code, a status no `Response` can be made with.
 */
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signAwsRequest } from "../../src/cloud/aws-sigv4.js";
import { resolvedSecret } from "../../src/environments/secret.js";
import { withoutEchoed, withoutEchoedErrors } from "../../src/models/echoed-secrets.js";
import { refusalsOf, sentOf } from "../../src/models/secret-refusals.js";

const chunked = (parts: readonly string[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
const scrubbed = (parts: readonly string[], secrets: readonly string[]): Promise<string> =>
  withoutEchoed(new Response(chunked(parts), { status: 401 }), secrets).text();
const accepted = (parts: readonly string[], secrets: readonly string[]): Promise<string> =>
  withoutEchoedErrors(new Response(chunked(parts)), secrets).text();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#1619: secrets that hold or overlap one another", () => {
  const LONG = "acme-team-LONG-CREDENTIAL-TAIL";
  const cases: readonly (readonly [string, string, readonly string[], string])[] = [
    ["one that starts another", `key ${LONG}.`, [LONG, "acme-team"], "key [key]."],
    ["one in the middle of another", `key ${LONG}.`, ["CREDENTIAL", LONG], "key [key]."],
    ["one that ends another", `key ${LONG}.`, ["TIAL-TAIL", LONG], "key [key]."],
    ["two that overlap", "<abcdefghiXYZ>", ["abcdefgh", "efghiXYZ"], "<[key]>"],
    ["three in a chain", "<aaaabbbbccccdddd>", ["aaaabbbb", "bbbbcccc", "ccccdddd"], "<[key]>"],
    ["one that overlaps itself", "<abababababab>", ["abababab"], "<[key]>"],
    ["two side by side", "<firstkeysecond-key>", ["firstkey", "second-key"], "<[key][key]>"],
    [
      "the start of a longer one, which never comes",
      "acme-team-LONG-no",
      [LONG, "acme-team"],
      "[key]-LONG-no",
    ],
    ["the longer one's start alone", "acme-tea", [LONG], "acme-tea"],
    ["one again after it", `${LONG}acme-team`, [LONG, "acme-team"], "[key][key]"],
  ];

  it.each(cases)(
    "%s: gone whole, wherever the chunks cut it",
    async (_what, text, secrets, clean) => {
      expect(await scrubbed([text], secrets)).toBe(clean);
      expect(await scrubbed(Array.from(text), secrets)).toBe(clean);
      for (let one = 0; one <= text.length; one += 1)
        for (let two = one; two <= text.length; two += 1)
          expect(
            await scrubbed([text.slice(0, one), text.slice(one, two), text.slice(two)], secrets),
          ).toBe(clean);
    },
  );

  it("a run of overlaps is replaced as it begins, not once it ends", async () => {
    const texts = ["x abababab", ...Array.from({ length: 50 }, () => "abababab"), " end"];
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const text = texts[sent];
          sent += 1;
          if (text === undefined) controller.close();
          else controller.enqueue(new TextEncoder().encode(text));
        },
      },
      { highWaterMark: 0 },
    );
    const reader = withoutEchoed(new Response(body, { status: 500 }), [
      "abababab",
    ]).body?.getReader();
    const read = async () => Buffer.from((await reader?.read())?.value ?? []).toString();
    expect(await read()).toBe("x [key]");
    expect(sent).toBe(1);
    expect(await read()).toBe(" end");
    await reader?.cancel();
  });
});

describe("#1619: what is no secret to look for", () => {
  it("a word or a number shorter than eight characters: the error keeps its code", async () => {
    const body = `{"error":{"code":1234,"message":"none"}}`;
    expect(await scrubbed([body], ["1234", "none", "error"])).toBe(body);
  });

  it("white space makes a short one no longer", async () => {
    expect(await scrubbed(["none of it"], ["none      "])).toBe("none of it");
  });
});

describe("#1619: an accepted answer", () => {
  const KEY = "sk-CANARY-key";

  it.each([
    ["an error event of a stream", `data: {"error":{"message":"bad ${KEY}"}}\n\n`],
    ["one that names itself first", `event: error\ndata: {"message":"bad ${KEY}"}\n\n`],
    ["one with carriage returns", `data: {}\r\n\r\nevent: error\r\ndata: bad ${KEY}\r\n\r\n`],
    ["a typed one", `data: {"type": "error", "message": "bad ${KEY}"}\n\n`],
    ["an error told in JSON with a 200", `{"error": "bad ${KEY}"}`],
    ["one that says last that it is one", `data: {"message":"bad ${KEY}","type":"error"}\n\n`],
    ["one named after its data", `data: {"detail":"${KEY}"}\r\nevent: error\r\n\r\n`],
    ["one whose body ends with the mark", `{"message": "bad ${KEY}", "error": {"code": 1}}`],
  ])("%s comes without the key, wherever the chunks cut it", async (_what, text) => {
    for (const parts of [[text], Array.from(text)]) {
      const shown = await accepted(parts, [KEY]);
      expect(shown).toBe(text.replace(KEY, "[key]"));
    }
  });

  it("what the model wrote is as it wrote it, before an error and after one", async () => {
    const text = [
      `data: {"error":null,"text":"use ${KEY}"}`,
      `data: {"error":{"message":"${KEY}"}}`,
      `data: {"text":"an \\"error\\": \\"${KEY}\\""}`,
      "",
    ].join("\n\n");
    const clean = text.replace(`{"message":"${KEY}"}`, `{"message":"[key]"}`);
    expect(await accepted([text], [KEY])).toBe(clean);
    expect(await accepted(Array.from(text), [KEY])).toBe(clean);
  });

  /** What each chunk of `parts` lets out, read one by one. */
  const letOut = async (parts: readonly string[]): Promise<string[]> => {
    const shown: string[] = [];
    let asked = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const part = parts[asked];
          asked += 1;
          if (part === undefined) controller.close();
          else controller.enqueue(new TextEncoder().encode(part));
        },
      },
      { highWaterMark: 0 },
    );
    const clean = withoutEchoedErrors(new Response(body), [KEY]).body;
    if (clean === null) return shown;
    for await (const chunk of clean as AsyncIterable<Uint8Array>)
      shown[asked - 1] = Buffer.from(chunk).toString();
    return Array.from({ length: asked }, (_, at) => shown[at] ?? "");
  };

  it("only an event that holds the key waits for its end: what stands before it, and every other event, goes at once", async () => {
    expect(
      await letOut(["data: a", "b\n\n", `data: x ${KEY} y`, " z", "\n", "\ndata: c", "\n\n"]),
    ).toEqual(["data: a", "b\n\n", "data: x ", "", "", `${KEY} y z\n\ndata: c`, "\n\n", ""]);
  });

  it("an event told to be an error goes on as soon as it says so", async () => {
    expect(await letOut([`data: {"m":"${KEY}",`, `"type":"error"`, `,"n":"${KEY}"}`])).toEqual([
      `data: {"m":"`,
      `[key]","type":"error"`,
      `,"n":"[key]"}`,
      "",
    ]);
  });

  it("no more than 64 KiB of an event are held: past them it goes as it was written", async () => {
    const long = "x".repeat(64 * 1024 - KEY.length);
    expect(await letOut([KEY, long, "y", "z"])).toEqual(["", "", `${KEY}${long}y`, "z", ""]);
  });

  it("a body that ends while its last event is held is whole, as it was written", async () => {
    expect(await accepted([`data: {"text":"use `, KEY, `"}`], [KEY])).toBe(
      `data: {"text":"use ${KEY}"}`,
    );
  });

  it("a stream that cannot go on fails without the key", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.error(new Error(`lost ${KEY}`));
      },
    });
    const failure = await withoutEchoedErrors(new Response(body), [KEY])
      .text()
      .catch((error: unknown) => error);
    expect(inspect(failure)).not.toContain(KEY);
    expect((failure as Error).message).toBe("lost [key]");
  });

  it("Bedrock's frames, an answer with no body and a request with no secret are handed on as they are", () => {
    const framed = new Response("x", {
      headers: { "content-type": "application/vnd.amazon.eventstream" },
    });
    const empty = new Response(null, { status: 204 });
    const plain = new Response("x");
    expect(withoutEchoedErrors(framed, [KEY])).toBe(framed);
    expect(withoutEchoedErrors(empty, [KEY])).toBe(empty);
    expect(withoutEchoedErrors(plain, [])).toBe(plain);
  });
});

describe("#1619: what a request's transport gives back", () => {
  const KEY = "sk-CANARY-key";
  const secret = resolvedSecret("K", KEY);
  const sent = sentOf([{ secret, isHeader: false }]);
  const init = { method: "POST", headers: { authorization: `Bearer ${KEY}` } };
  const through = (answer: () => Promise<Response>, by = sent) =>
    refusalsOf(answer, by)("https://x.test/v1", init);

  it("a status no Response is made with stays what it is, and its body is scrubbed", async () => {
    const odd = new Response(`limited ${KEY}`, { status: 500 });
    Object.defineProperties(odd, { status: { value: 999 }, url: { value: "https://x.test/v1" } });
    const answer = await through(() => Promise.resolve(odd));
    expect([answer.status, answer.ok, answer.url]).toEqual([999, false, "https://x.test/v1"]);
    expect(await answer.text()).toBe("limited [key]");
  });

  it("an error it throws has the key in no text, no cause and no error it holds; it is the same error", async () => {
    const cause = new AggregateError([new Error(`one ${KEY}`), `two ${KEY}`], `all ${KEY}`);
    const thrown = Object.assign(new TypeError(`proxy refused Bearer ${KEY}`, { cause }), {
      code: "EPROXY",
      target: KEY,
    });
    cause.cause = thrown;
    const failure = await through(() => Promise.reject(thrown)).catch((error: unknown) => error);
    expect(failure).toBe(thrown);
    expect(thrown.message).toBe("proxy refused Bearer [key]");
    expect(thrown.code).toBe("EPROXY");
    expect(inspect(failure, { depth: 9, showHidden: true })).not.toContain("CANARY");
  });

  it("a DOMException, whose message is its class's, and a thrown text", async () => {
    for (const thrown of [new DOMException(`aborted ${KEY}`, "AbortError"), `lost ${KEY}`]) {
      // an aborted `fetch` sends nothing and rejects with the signal's reason, whatever it is
      const aborted = { signal: AbortSignal.abort(thrown) };
      const failure = await through(() => fetch("http://127.0.0.1", aborted)).catch(
        (error: unknown) => error,
      );
      expect(inspect(failure)).not.toContain("CANARY");
      expect(failure instanceof DOMException ? failure.name : "AbortError").toBe("AbortError");
    }
  });

  it("the session token of AWS keys the chain found, as AWS quotes its canonical string", async () => {
    const headers = signAwsRequest(
      {
        method: "POST",
        host: "bedrock-runtime.eu-west-1.amazonaws.com",
        path: "/",
        headers: {},
        body: "{}",
        service: "bedrock",
        region: "eu-west-1",
        now: new Date(0),
      },
      { accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "SESSION-CANARY" },
    );
    const answer = await refusalsOf(
      () => Promise.resolve(new Response("x-amz-security-token:SESSION-CANARY\n", { status: 403 })),
      [],
    )("https://x.test", { headers });
    expect(await answer.text()).toBe("x-amz-security-token:[key]\n");
  });
});

describe("#1619: an accepted call's body", () => {
  /** How often a form was read while the request was sent and answered. */
  const formsRead = async (type: string | undefined, body: RequestInit["body"]) => {
    const read = vi.spyOn(URLSearchParams.prototype, "values");
    const secret = resolvedSecret("SA", "service-account-json");
    await refusalsOf(
      () => Promise.resolve(new Response(null, { status: 204 })),
      sentOf([{ secret, isHeader: false }]),
    )("https://x.test", {
      method: "POST",
      headers: type === undefined ? {} : { "content-type": type },
      body,
    });
    return read.mock.calls.length;
  };

  it.each([
    ["JSON", "application/json", "{}", 0],
    ["one of no type", undefined, "a=1", 0],
    ["a form", "application/x-www-form-urlencoded", "a=1", 1],
    ["a form with its charset", "Application/X-WWW-Form-Urlencoded; charset=UTF-8", "a=1", 1],
    ["a type that starts like one", "application/x-www-form-urlencoded2", "a=1", 0],
    [
      "a form longer than any token exchange",
      "application/x-www-form-urlencoded",
      `a=${"x".repeat(70_000)}`,
      0,
    ],
  ])("%s is read as a form %#: only a short one of that type", async (_what, type, body, times) => {
    expect(await formsRead(type, body)).toBe(times);
  });

  it("the fields fetch encodes itself are read too", async () => {
    expect(await formsRead(undefined, new URLSearchParams({ a: "1" }))).toBe(1);
  });
});
