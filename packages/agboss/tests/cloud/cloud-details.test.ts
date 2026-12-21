/**
 * #1618 AC1 and AC5: the edges of the cloud foundation's small pieces — the canonical request's encodings, the
 * metadata services' answers, STS's XML, the renewing cache, the link-local hosts, the stream's signals.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  bodyHashOf,
  canonicalPathOf,
  canonicalQueryOf,
  signedHeadersOf,
  uriEncode,
} from "../../src/cloud/aws-sigv4-canonical.js";
import { amzDateOf, presignAwsUrl, signAwsRequest } from "../../src/cloud/aws-sigv4.js";
import {
  credentialsOfJson,
  ecsCredentials,
  podIdentityCredentials,
  type MetadataIo,
} from "../../src/cloud/aws-metadata.js";
import { credentialsOfStsXml, refusalOfStsXml, tagOf } from "../../src/cloud/aws-sts-xml.js";
import { metadataUrlOf } from "../../src/cloud/metadata-hosts.js";
import {
  FIRST_BACKOFF_MS,
  MOST_BACKOFF_MS,
  REFRESH_AHEAD_MS,
  RefreshingCache,
} from "../../src/cloud/refreshing-cache.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { AwsSignalScanner } from "../../src/models/calls/aws-event-stream-signals.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { milliseconds } from "../models/time.js";
import { encodeAwsFrame } from "./aws-event-stream-encoder.js";
import { files, routed, on } from "./cloud.fixture.js";

describe("#1618 AC1: the canonical request", () => {
  it("encodes every byte but the unreserved ones, upper-case hex, and the five that encodeURIComponent leaves", () => {
    expect(uriEncode("AZaz09-._~")).toBe("AZaz09-._~");
    expect(uriEncode("!'()*")).toBe("%21%27%28%29%2A");
    expect(uriEncode("a b/c:d+é")).toBe("a%20b%2Fc%3Ad%2B%C3%A9");
  });

  it("the path of S3 is each segment decoded and encoded once, empty ones and a trailing slash kept", () => {
    expect(canonicalPathOf("/a%20b/c%2Fd//e/", "s3")).toBe("/a%20b/c%2Fd//e/");
    expect(canonicalPathOf("/", "s3")).toBe("/");
    expect(canonicalPathOf("", "s3")).toBe("/");
    expect(canonicalPathOf("/bad%zz", "s3")).toBe("/bad%25zz");
    expect(canonicalPathOf("/test$file.text", "s3")).toBe("/test%24file.text");
  });

  it("the path of every other service is encoded again, dot segments resolved, empty ones dropped, a trailing slash kept", () => {
    expect(canonicalPathOf("/model/a%3Ab/converse", "bedrock")).toBe("/model/a%253Ab/converse");
    expect(canonicalPathOf("/a/./b/../c//d", "sts")).toBe("/a/c/d");
    expect(canonicalPathOf("/a/b/", "sts")).toBe("/a/b/");
    expect(canonicalPathOf("/", "sts")).toBe("/");
    expect(canonicalPathOf("", "sts")).toBe("/");
    expect(canonicalPathOf("/../..", "sts")).toBe("/");
    expect(canonicalPathOf("/a/..", "sts")).toBe("/");
    expect(canonicalPathOf("/a b", "sts")).toBe("/a%20b");
  });

  it("the query is each name and value encoded, sorted by name and then value, a list's values each", () => {
    expect(canonicalQueryOf(undefined)).toBe("");
    expect(canonicalQueryOf({})).toBe("");
    expect(canonicalQueryOf({ b: "2", a: ["z", "y"], "c d": "e f" })).toBe(
      "a=y&a=z&b=2&c%20d=e%20f",
    );
    expect(canonicalQueryOf({ a: "b", A: "c" })).toBe("A=c&a=b");
    expect(canonicalQueryOf({ lifecycle: "" })).toBe("lifecycle=");
  });

  it("the signed headers are lowercased, trimmed, their runs of spaces made one, sorted; the ones that change in transit are left out", () => {
    expect(
      signedHeadersOf({
        "X-Amz-Date": "  20150830T123600Z ",
        Host: "a.b",
        "My-Header": 'a   "b  c"  d',
        Authorization: "x",
        "User-Agent": "u",
        Connection: "keep-alive",
        "Transfer-Encoding": "chunked",
        "X-Amzn-Trace-Id": "t",
        Expect: "100",
        "Content-Type": "application/json",
      }),
    ).toEqual([
      ["content-type", "application/json"],
      ["host", "a.b"],
      ["my-header", 'a "b c" d'],
      ["x-amz-date", "20150830T123600Z"],
    ]);
  });

  it("the body is hashed as its bytes: none is the empty hash, a text its UTF-8, bytes themselves", () => {
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    expect(bodyHashOf(undefined)).toBe(empty);
    expect(bodyHashOf("")).toBe(empty);
    expect(bodyHashOf("é")).toBe(bodyHashOf(new TextEncoder().encode("é")));
    expect(bodyHashOf("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("#1618 AC1: signing", () => {
  const request = {
    method: "post",
    host: "h.amazonaws.com",
    path: "/",
    service: "svc",
    region: "us-east-1",
    now: new Date("2015-08-30T12:36:00.123Z"),
  };
  const keys = { accessKeyId: "AKID", secretAccessKey: "SECRET" };

  it("adds the date, the content hash and the token it is given, and signs them", () => {
    const signed = signAwsRequest({ ...request, body: "x" }, { ...keys, sessionToken: "TOK" });

    expect(Object.keys(signed)).toEqual([
      "x-amz-date",
      "x-amz-content-sha256",
      "x-amz-security-token",
      "authorization",
    ]);
    expect(signed["x-amz-date"]).toBe("20150830T123600Z");
    expect(signed["x-amz-content-sha256"]).toBe(bodyHashOf("x"));
    expect(signed.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,",
    );
  });

  it("leaves the hash header out when told, and has no token header without a token", () => {
    const signed = signAwsRequest({ ...request, contentSha256Header: false }, keys);

    expect(Object.keys(signed)).toEqual(["x-amz-date", "authorization"]);
    expect(signed.authorization).toContain("SignedHeaders=host;x-amz-date,");
  });

  it("signs UNSIGNED-PAYLOAD when asked, a different signature than the body's hash gives", () => {
    const unsigned = signAwsRequest({ ...request, unsignedPayload: true, body: "x" }, keys);
    const hashed = signAwsRequest({ ...request, body: "x" }, keys);

    expect(unsigned["x-amz-content-sha256"]).toBe("UNSIGNED-PAYLOAD");
    expect(unsigned.authorization).not.toBe(hashed.authorization);
  });

  it("the method is upper-cased, a body changes the signature, a header or a query too", () => {
    const base = signAwsRequest(request, keys).authorization;

    expect(signAwsRequest({ ...request, method: "POST" }, keys).authorization).toBe(base);
    expect(signAwsRequest({ ...request, method: "GET" }, keys).authorization).not.toBe(base);
    expect(signAwsRequest({ ...request, body: "x" }, keys).authorization).not.toBe(base);
    expect(signAwsRequest({ ...request, headers: { "x-a": "1" } }, keys).authorization).not.toBe(
      base,
    );
    expect(signAwsRequest({ ...request, query: { a: "1" } }, keys).authorization).not.toBe(base);
    expect(signAwsRequest({ ...request, region: "eu-west-1" }, keys).authorization).not.toBe(base);
    expect(signAwsRequest({ ...request, service: "other" }, keys).authorization).not.toBe(base);
    expect(signAwsRequest(request, { ...keys, secretAccessKey: "OTHER" }).authorization).not.toBe(
      base,
    );
  });

  it("the compact date has no separators and no milliseconds", () => {
    expect(amzDateOf(new Date("2026-01-05T09:00:00.999Z"))).toBe("20260105T090000Z");
  });

  it("a presigned URL names its host and port, its scheme, its expiry, and carries the query it was given, sorted", () => {
    const url = presignAwsUrl(
      {
        ...request,
        host: "db.test:5432",
        protocol: "http:",
        path: "/p",
        query: { b: "2", a: "1" },
        expiresInSeconds: 900,
      },
      keys,
    );

    expect(url.origin).toBe("http://db.test:5432");
    expect(url.pathname).toBe("/p");
    expect([...url.searchParams.keys()]).toEqual(
      [
        "a",
        "b",
        "X-Amz-Algorithm",
        "X-Amz-Credential",
        "X-Amz-Date",
        "X-Amz-Expires",
        "X-Amz-SignedHeaders",
        "X-Amz-Signature",
      ]
        .sort((a, b) => (a < b ? -1 : 1))
        .filter((key) => key !== "X-Amz-Signature")
        .concat("X-Amz-Signature"),
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Credential")).toBe(
      "AKID/20150830/us-east-1/svc/aws4_request",
    );
    expect(url.searchParams.has("X-Amz-Security-Token")).toBe(false);
  });

  it("a presigned URL is https by default, and signs UNSIGNED-PAYLOAD only when asked", () => {
    const base = { ...request, expiresInSeconds: 60 };

    expect(presignAwsUrl(base, keys).protocol).toBe("https:");
    expect(presignAwsUrl({ ...base, unsignedPayload: true }, keys).search).not.toBe(
      presignAwsUrl(base, keys).search,
    );
  });
});

describe("#1618 AC1: what the metadata services answer", () => {
  const io = (
    environment: NodeJS.ProcessEnv,
    asked: string[] = [],
    reply = () =>
      Response.json({
        AccessKeyId: "K",
        SecretAccessKey: "S",
        Token: "T",
        Expiration: "2030-01-01T00:00:00Z",
      }),
  ): MetadataIo => ({
    environment,
    readFile: files({ "/tok": "bearer\n" }),
    fetch: (url, init) => {
      asked.push(
        `${url instanceof Request ? url.url : url.toString()} ${JSON.stringify(init?.headers ?? {})}`,
      );
      return Promise.resolve(reply());
    },
  });

  it("credentials are their key, secret, token and expiry; a token and an expiry may be left out; no key or secret is refused", () => {
    expect(
      credentialsOfJson({
        AccessKeyId: "K",
        SecretAccessKey: "S",
        Token: "T",
        Expiration: "2030-01-01T00:00:00Z",
      }),
    ).toEqual({
      accessKeyId: "K",
      secretAccessKey: "S",
      sessionToken: "T",
      expiresAt: Date.parse("2030-01-01T00:00:00Z"),
    });
    expect(credentialsOfJson({ AccessKeyId: "K", SecretAccessKey: "S" })).toEqual({
      accessKeyId: "K",
      secretAccessKey: "S",
    });
    expect(
      credentialsOfJson({ AccessKeyId: "K", SecretAccessKey: "S", Expiration: "never" }),
    ).toEqual({ accessKeyId: "K", secretAccessKey: "S" });
    for (const bad of [
      undefined,
      null,
      [],
      "x",
      { AccessKeyId: "K" },
      { SecretAccessKey: "S" },
      { AccessKeyId: 1, SecretAccessKey: "S" },
    ])
      expect(() => credentialsOfJson(bad)).toThrow(/answered no credentials/);
  });

  it("Pod Identity sends the bearer of the token file, else the environment's token, else none", async () => {
    const asked: string[] = [];
    const base = { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" };

    const uri = base.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    await podIdentityCredentials(
      io({ ...base, AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/tok" }, asked),
      uri,
    );
    await podIdentityCredentials(
      io({ ...base, AWS_CONTAINER_AUTHORIZATION_TOKEN: "envtok" }, asked),
      uri,
    );
    await podIdentityCredentials(
      io(
        {
          ...base,
          AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "",
          AWS_CONTAINER_AUTHORIZATION_TOKEN: "",
        },
        asked,
      ),
      uri,
    );

    expect(asked.map((line) => line.split(" ").slice(1).join(" "))).toEqual([
      '{"authorization":"bearer"}',
      '{"authorization":"envtok"}',
      "{}",
    ]);
  });

  it("an answer that is not a success or not JSON is refused naming the service and the status", async () => {
    const down = () => new Response("no", { status: 503 });
    const env = {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1/c",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/r",
    };

    await expect(
      podIdentityCredentials(io(env, [], down), env.AWS_CONTAINER_CREDENTIALS_FULL_URI),
    ).rejects.toThrow(/the Pod Identity agent answered 503/);
    await expect(ecsCredentials(io(env, [], down), "/r")).rejects.toThrow(
      /the ECS credentials endpoint answered 503/,
    );
    await expect(
      podIdentityCredentials(
        io(env, [], () => new Response("not json")),
        env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
      ),
    ).rejects.toThrow(/answered no credentials/);
  });

  it("the ECS endpoint is the task's own address, a relative URI with or without its slash", async () => {
    const asked: string[] = [];

    await ecsCredentials(io({}, asked), "/v2/x");
    await ecsCredentials(io({ AWS_CONTAINER_AUTHORIZATION_TOKEN: "" }, asked), "v2/y");

    expect(asked[0]).toMatch(/^http:\/\/169\.254\.170\.2\/v2\/x \{\}$/);
    expect(asked[1]).toMatch(/^http:\/\/169\.254\.170\.2\/v2\/y \{\}$/);
  });
});

describe("#1618 AC1: STS answers", () => {
  it("finds a tag's text, decodes its entities, and is none for a tag that is not there or is empty-nested", () => {
    expect(tagOf("<a><b>x &amp; &lt;y&gt; &quot;z&quot; &apos;w&apos;</b></a>", "b")).toBe(
      "x & <y> \"z\" 'w'",
    );
    expect(tagOf("<a>1</a><a>2</a>", "a")).toBe("1");
    expect(tagOf("<a></a>", "a")).toBe("");
    expect(tagOf("<b>x</b>", "a")).toBeUndefined();
    expect(tagOf("<ab>x</ab>", "a")).toBeUndefined();
  });

  it("credentials need the key, the secret, the token and a date; each missing one is refused", () => {
    const xml = (parts: Record<string, string>) =>
      Object.entries(parts)
        .map(([tag, value]) => `<${tag}>${value}</${tag}>`)
        .join("");
    const all = {
      AccessKeyId: "K",
      SecretAccessKey: "S",
      SessionToken: "T",
      Expiration: "2030-01-01T00:00:00Z",
    };

    expect(credentialsOfStsXml(xml(all))).toEqual({
      accessKeyId: "K",
      secretAccessKey: "S",
      sessionToken: "T",
      expiresAt: Date.parse(all.Expiration),
    });
    for (const missing of Object.keys(all)) {
      const rest = Object.fromEntries(Object.entries(all).filter(([key]) => key !== missing));
      expect(() => credentialsOfStsXml(xml(rest)), missing).toThrow(ConfigError.ModelProvider);
    }
    expect(() => credentialsOfStsXml(xml({ ...all, Expiration: "soon" }))).toThrow(
      /no usable Expiration/,
    );
  });

  it("a refusal says its status, code and message cut short — and never more", () => {
    expect(
      refusalOfStsXml(403, "<Error><Code>AccessDenied</Code><Message>nope</Message></Error>")
        .message,
    ).toBe("AWS credentials: STS answered 403 (AccessDenied: nope)");
    expect(refusalOfStsXml(500, "<Error><Code>Boom</Code></Error>").message).toBe(
      "AWS credentials: STS answered 500 (Boom)",
    );
    expect(refusalOfStsXml(500, "garbage").message).toBe(
      "AWS credentials: STS answered 500 (no error code)",
    );
    expect(
      refusalOfStsXml(400, `<Code>C</Code><Message>${"m".repeat(300)}</Message>`).message,
    ).toHaveLength("AWS credentials: STS answered 400 (C: ".length + 200 + 1);
  });
});

describe("#1618 AC1: the hosts a credential may come from", () => {
  it("each service has its addresses, and takes http and https only", () => {
    expect(metadataUrlOf("http://169.254.170.23/x", "pod-identity", "S").hostname).toBe(
      "169.254.170.23",
    );
    expect(metadataUrlOf("https://[fd00:ec2::23]/x", "pod-identity", "S").hostname).toBe(
      "[fd00:ec2::23]",
    );
    for (const host of ["127.0.0.1", "[::1]", "localhost"])
      expect(metadataUrlOf(`http://${host}:2/x`, "pod-identity", "S").hostname).toBe(host);
    expect(() => metadataUrlOf("http://169.254.170.2/x", "pod-identity", "S")).toThrow(
      /is not a pod-identity metadata address/,
    );
    expect(() => metadataUrlOf("ftp://169.254.170.23/x", "pod-identity", "S")).toThrow(
      ConfigError.ModelProvider,
    );
    expect(() => metadataUrlOf("", "pod-identity", "S")).toThrow(ConfigError.ModelProvider);
    // the refusal names the setting and the hosts allowed, never the URL it was given
    expect(() =>
      metadataUrlOf("https://user:pw@evil.example.com/", "pod-identity", "THE_VAR"),
    ).toThrow(
      "THE_VAR is not a pod-identity metadata address (169.254.170.23, [fd00:ec2::23], 127.0.0.1, [::1], localhost)",
    );
  });

  it("an Azure identity endpoint is a loopback or any link-local address, and nothing near them", () => {
    for (const ok of [
      "http://127.0.0.1:41823/m",
      "http://localhost/m",
      "http://[::1]/m",
      "http://169.254.129.4:8081/m",
      "http://169.254.0.1/m",
      "http://169.254.1.123/m",
    ])
      expect(metadataUrlOf(ok, "azure-identity", "S").href).toBe(ok);
    for (const bad of [
      "http://169.255.1.1/m",
      "http://169.254.1.1.evil.com/m",
      "http://10.0.0.1/m",
      "http://x169.254.1.1/m",
    ])
      expect(() => metadataUrlOf(bad, "azure-identity", "S"), bad).toThrow(
        ConfigError.ModelProvider,
      );
  });
});

describe("#1618: the renewing cache", () => {
  const cacheOf = (lifetime: number, clock = new VirtualClock()) => {
    let n = 0;
    const cache = new RefreshingCache(
      () => Promise.resolve({ value: `v${String((n += 1))}`, lifetimeMs: lifetime }),
      clock,
    );
    return { cache, clock, exchanges: () => n };
  };

  it("renews five minutes before the end and no earlier: behind the value in hand, which is served at once", async () => {
    const { cache, clock, exchanges } = cacheOf(10 * 60_000);
    expect(REFRESH_AHEAD_MS).toBe(300_000);
    expect(await cache.get()).toBe("v1");

    await clock.advance(milliseconds(5 * 60_000 - 1));
    expect(await cache.get()).toBe("v1");
    expect(exchanges()).toBe(1);
    await clock.advance(milliseconds(1));
    expect(await cache.get()).toBe("v1");
    await nextTurn();
    expect(exchanges()).toBe(2);
    expect(await cache.get()).toBe("v2");
  });

  it("a slow exchange in the renewal window delays no caller: one exchange runs behind them all", async () => {
    const clock = new VirtualClock();
    let answer: ((fresh: { value: string; lifetimeMs: number }) => void) | undefined;
    let calls = 0;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ value: "v1", lifetimeMs: 10 * 60_000 })
        : new Promise<{ value: string; lifetimeMs: number }>((resolve) => (answer = resolve));
    }, clock);
    await cache.get();
    await clock.advance(milliseconds(6 * 60_000));

    expect(await Promise.all([cache.get(), cache.get(), cache.get()])).toEqual(["v1", "v1", "v1"]);
    expect(calls).toBe(2);
    answer?.({ value: "v2", lifetimeMs: 10 * 60_000 });
    await nextTurn();
    expect(await cache.get()).toBe("v2");
  });

  it("a failed renewal serves the value in hand until it has ended, and fails then; a first failure is a failure", async () => {
    const clock = new VirtualClock();
    let healthy = true;
    const cache = new RefreshingCache(
      () =>
        healthy
          ? Promise.resolve({ value: "ok", lifetimeMs: 600_000 })
          : Promise.reject(new Error("down")),
      clock,
    );
    healthy = false;
    await expect(cache.get()).rejects.toThrow("down");
    await clock.advance(milliseconds(FIRST_BACKOFF_MS));
    healthy = true;
    await cache.get();
    healthy = false;

    await clock.advance(milliseconds(599_999));
    expect(await cache.get()).toBe("ok");
    await clock.advance(milliseconds(1));
    await expect(cache.get()).rejects.toThrow("down");
  });

  it("a failed exchange is not tried again before its backoff, doubled at each failure up to a minute, and a success forgets it", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    let healthy = false;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return healthy
        ? Promise.resolve({ value: "later", lifetimeMs: 1e9 })
        : Promise.reject(new Error(`down ${String(calls)}`));
    }, clock);

    await expect(cache.get()).rejects.toThrow("down 1");
    // within the backoff: the same failure at once, no exchange
    await expect(cache.get()).rejects.toThrow("down 1");
    await clock.advance(milliseconds(FIRST_BACKOFF_MS - 1));
    await expect(cache.get()).rejects.toThrow("down 1");
    expect(calls).toBe(1);
    await clock.advance(milliseconds(1));
    await expect(cache.get()).rejects.toThrow("down 2");
    // doubled: two seconds now
    await clock.advance(milliseconds(2 * FIRST_BACKOFF_MS - 1));
    await expect(cache.get()).rejects.toThrow("down 2");
    await clock.advance(milliseconds(1));
    await expect(cache.get()).rejects.toThrow("down 3");
    for (let wait = 4 * FIRST_BACKOFF_MS; wait < MOST_BACKOFF_MS; wait *= 2) {
      await clock.advance(milliseconds(wait));
      await cache.get().catch(() => undefined);
    }
    const before = calls;
    await clock.advance(milliseconds(MOST_BACKOFF_MS - 1));
    await cache.get().catch(() => undefined);
    expect(calls).toBe(before);
    await clock.advance(milliseconds(1));
    healthy = true;
    expect(await cache.get()).toBe("later");
    expect(MOST_BACKOFF_MS).toBe(60_000);
  });

  it("a renewal that fails behind a valid value waits its backoff before the next try", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ value: "v1", lifetimeMs: 10 * 60_000 })
        : Promise.reject(new Error("down"));
    }, clock);
    await cache.get();
    await clock.advance(milliseconds(6 * 60_000));

    expect(await cache.get()).toBe("v1");
    await nextTurn();
    expect(await cache.get()).toBe("v1");
    await nextTurn();
    expect(calls).toBe(2);
    await clock.advance(milliseconds(FIRST_BACKOFF_MS));
    expect(await cache.get()).toBe("v1");
    await nextTurn();
    expect(calls).toBe(3);
  });

  it("rejected drops only a value that matches", async () => {
    const { cache, exchanges } = cacheOf(1e9);
    await cache.get();

    cache.rejected((value) => value === "other");
    expect(await cache.get()).toBe("v1");
    cache.rejected((value) => value === "v1");
    expect(await cache.get()).toBe("v2");
    expect(exchanges()).toBe(2);
  });

  it("rejected before anything is held does nothing", async () => {
    const { cache } = cacheOf(1e9);

    cache.rejected(() => true);

    expect(await cache.get()).toBe("v1");
  });
});

describe("#1618 AC5: the signals of a binary stream", () => {
  const scan = (...frames: Uint8Array[]) => new AwsSignalScanner().push(Buffer.concat(frames));
  const event = (eventType: string, payload: unknown) =>
    encodeAwsFrame({ eventType, payload: JSON.stringify(payload) });

  it("content is text, reasoning (text, signature or redacted) or a tool call's start or input; the metadata frame ends the stream", () => {
    const content = { kind: "content" };
    expect(scan(event("contentBlockDelta", { delta: { text: "a" } }))).toEqual([content]);
    expect(
      scan(event("contentBlockDelta", { delta: { reasoningContent: { text: "a" } } })),
    ).toEqual([content]);
    expect(
      scan(event("contentBlockDelta", { delta: { reasoningContent: { signature: "a" } } })),
    ).toEqual([content]);
    expect(
      scan(event("contentBlockDelta", { delta: { reasoningContent: { redactedContent: "a" } } })),
    ).toEqual([content]);
    expect(scan(event("contentBlockDelta", { delta: { toolUse: { input: "{" } } }))).toEqual([
      content,
    ]);
    expect(
      scan(event("contentBlockStart", { start: { toolUse: { toolUseId: "t", name: "n" } } })),
    ).toEqual([content]);
    expect(scan(event("metadata", { usage: {} }))).toEqual([{ kind: "end" }]);
    expect(scan(event("metadata", "not an object"))).toEqual([{ kind: "end" }]);
  });

  it("everything else says nothing: an empty delta, a block start without a tool, other events, a payload that is no object or no JSON", () => {
    expect(scan(event("contentBlockDelta", { delta: { text: "" } }))).toEqual([]);
    expect(scan(event("contentBlockDelta", { delta: { toolUse: { input: "" } } }))).toEqual([]);
    expect(scan(event("contentBlockDelta", { delta: { reasoningContent: {} } }))).toEqual([]);
    expect(scan(event("contentBlockDelta", { delta: "x" }))).toEqual([]);
    expect(scan(event("contentBlockDelta", {}))).toEqual([]);
    expect(scan(event("contentBlockStart", { start: {} }))).toEqual([]);
    expect(scan(event("contentBlockStart", { start: "x" }))).toEqual([]);
    expect(scan(event("messageStart", { role: "assistant" }))).toEqual([]);
    expect(scan(event("messageStop", { stopReason: "end_turn" }))).toEqual([]);
    expect(scan(event("contentBlockDelta", "x"))).toEqual([]);
    expect(scan(encodeAwsFrame({ eventType: "contentBlockDelta", payload: "not json" }))).toEqual(
      [],
    );
  });

  it("an exception frame is an error with its message and the failure its type means; a client error is none", () => {
    const exception = (type: string | undefined, payload: string) =>
      scan(
        encodeAwsFrame({
          messageType: "exception",
          ...(type === undefined ? {} : { exceptionType: type }),
          payload,
        }),
      );

    expect(exception("throttlingException", '{"message":"slow"}')).toEqual([
      { kind: "error", message: "slow", failure: "rate-limited" },
    ]);
    // a model's own failure in a stream is a 424: no outage of the provider's, not retried
    expect(exception("modelStreamErrorException", "{}")).toEqual([
      { kind: "error", message: "the stream failed", failure: undefined },
    ]);
    expect(exception("serviceUnavailableException", '{"message":5}')[0]).toMatchObject({
      message: "the stream failed",
      failure: "server-error",
    });
    expect(exception("modelTimeoutException", "{}")[0]).toMatchObject({ failure: "timeout" });
    expect(exception("validationException", "{}")[0]).toMatchObject({ failure: undefined });
    expect(exception("accessDeniedException", "{}")[0]).toMatchObject({ failure: undefined });
    expect(exception(undefined, "garbage")).toEqual([
      { kind: "error", message: "the stream failed", failure: "server-error" },
    ]);
  });

  it("a whole frame is progress; bytes that complete none are not (a trickle is a stall); finishing says nothing", () => {
    const scanner = new AwsSignalScanner();
    const frame = event("messageStart", { role: "assistant" });

    expect(scanner.progressed).toBe(false);
    scanner.push(frame.subarray(0, 5));
    expect(scanner.progressed).toBe(false);
    scanner.push(frame.subarray(5, frame.length - 1));
    expect(scanner.progressed).toBe(false);
    scanner.push(frame.subarray(frame.length - 1));
    expect(scanner.progressed).toBe(true);
    scanner.push(new Uint8Array());
    expect(scanner.progressed).toBe(false);
    expect(scanner.finish()).toEqual([]);
  });
});

describe("#1618: a fetch that records, as the fixtures use it", () => {
  it("answers 404 where nothing is routed, and records the request", async () => {
    const stub = routed(on("GET", "http://a.test/ok", () => new Response("yes")));

    expect((await stub.fetch("http://a.test/ok")).status).toBe(200);
    expect((await stub.fetch(new URL("http://a.test/other"))).status).toBe(404);
    expect(stub.asked.map((asked) => asked.url)).toEqual([
      "http://a.test/ok",
      "http://a.test/other",
    ]);
  });
});
