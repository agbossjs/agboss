/**
 * Round-3 mutation tests for cloud-auth (#1400, #1618, #1619): covers every remaining killable
 * survivor in secret stores, DB IAM auth, RefreshingCache, renewedOnce, secretRequest, VaultClient,
 * S3 answers/auth/client, UnreadableRecords, and S3Driver.
 */
import { describe, expect, it, vi } from "vitest";
import { AwsAuth } from "../../src/cloud/auth-descriptors.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { MongoIamAuth } from "../../src/cloud/db-mongo-auth.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { RefreshingCache } from "../../src/cloud/refreshing-cache.js";
import { renewedOnce } from "../../src/cloud/renewed-request.js";
import { secretRequest } from "../../src/cloud/secret-request.js";
import { VaultClient } from "../../src/cloud/vault-auth.js";
import { crc32c } from "../../src/cloud/crc32c.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { liveSecret, resolvedSecret, secret } from "../../src/environments/secret.js";
import { secretRotates, type Said } from "../../src/environments/secret-verdicts.js";
import { Clock, systemClock } from "../../src/infrastructure/clock.js";
import { listingPageOf, S3RequestError } from "../../src/infrastructure/s3/s3-answers.js";
import { s3SignerOf } from "../../src/infrastructure/s3/s3-auth.js";
import { S3Client } from "../../src/infrastructure/s3/s3-client.js";
import { UnreadableRecords } from "../../src/infrastructure/unreadable-records.js";
import { S3Driver } from "../../src/storage/s3-driver.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds } from "../../src/units/index.js";

const flushMicrotasks = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
};

const resolved = {
  region: "us-east-1",
  "aws.accessKeyId": "AKIAEXAMPLE1234",
  "aws.secretAccessKey": "SECRETEXAMPLE1234",
};

describe("cloud-auth r3: remaining killable survivors", () => {
  it("AwsSecretsManagerProvider rejects JSON null with NO_VALUE SecretStoreError", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const driver = AwsSecretsManagerProvider({
      region: "us-east-1",
      auth: AwsAuth.credentials({ accessKeyId: secret("AK"), secretAccessKey: secret("SK") }),
    });
    const provider = driver.create(resolved, {
      environment: {},
      fetch: () => Promise.resolve(new Response("null", { status: 200 })),
      clock,
      signal: new AbortController().signal,
    });
    await expect(
      provider.resolve(
        { secretId: "my-secret" },
        {
          fetch: () => Promise.resolve(new Response("null", { status: 200 })),
          clock,
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow("AWS Secrets Manager answered no secret value");
  });

  it("MongoIamAuth returns undefined from nextRefreshInMs when last is cleared", async () => {
    const clock2 = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    let imds = 0;
    const driver = MongoIamAuth({
      kind: "aws-iam",
      region: "us-east-1",
      auth: AwsAuth.iam(),
    });
    let markSecondReady: (() => void) | undefined;
    const secondReady = new Promise<void>((resolve) => {
      markSecondReady = resolve;
    });
    const iamSource = driver.createSource(
      { region: "us-east-1" },
      {
        url: "mongodb://db.local/app",
        clock: clock2,
        environment: {
          AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v2/credentials",
        },
        fetch: () => {
          imds += 1;
          const res = new Response(
            JSON.stringify({
              AccessKeyId: `AK${String(imds)}`,
              SecretAccessKey: `SK${String(imds)}`,
              Token: `TK${String(imds)}`,
              Expiration: new Date(clock2.now().getTime() + 120_000).toISOString(),
            }),
            { status: 200 },
          );
          if (imds === 2) markSecondReady?.();
          return Promise.resolve(res);
        },
      },
    );
    expect((await iamSource.credentials()).accessKeyId).toBe("AK1");
    await clock2.advance(ms(61_000));
    // Remaining = 59_000ms (> LEAST_LEFT_MS), so background renewal fetches AK2 while returning AK1
    const stillFirst = await iamSource.credentials();
    expect(stillFirst.accessKeyId).toBe("AK1");
    await secondReady;
    await flushMicrotasks(20);
    // Cache holds AK2 now while `last` is still AK1
    iamSource.rejected("AK1");
    expect(iamSource.nextRefreshInMs()).toBeUndefined();
  });

  it("GcpSecretManagerProvider rejects non-string/non-number array checksum matching crc32c text", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const bytes = Buffer.from("secret-value", "utf8");
    const checksum = String(crc32c(bytes));
    const driver = GcpSecretManagerProvider({ project: "p" });
    const fetcher: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("metadata")) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            payload: { data: bytes.toString("base64"), dataCrc32c: [checksum] },
          }),
          { status: 200 },
        ),
      );
    };
    const provider = driver.create(
      { project: "p" },
      { environment: {}, fetch: fetcher, clock, signal: new AbortController().signal },
    );
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: fetcher, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow("checksum");
  });

  it("RefreshingCache throws when held expires right before renewal fails and ignores background rejection after reject", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    let rejectRenewal: ((err: Error) => void) | undefined;
    const cache = new RefreshingCache<string>(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ value: "v1", lifetimeMs: ms(60_000) });
      return new Promise((_resolve, reject) => {
        rejectRenewal = reject;
      });
    }, clock);

    expect(await cache.get()).toBe("v1");
    await clock.advance(ms(55_000));
    const pending = cache.get();
    const assertion = expect(pending).rejects.toThrow("expired before reject");
    await clock.advance(ms(5_000)); // remaining === 0
    rejectRenewal?.(new Error("expired before reject"));
    await assertion;

    // Background renewal (remaining > LEAST_LEFT_MS) rejects after cache.rejected() — must not cause unhandledRejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const clock2 = new VirtualClock();
      let calls2 = 0;
      let rejectBg: ((err: Error) => void) | undefined;
      const cache2 = new RefreshingCache<string>(() => {
        calls2 += 1;
        if (calls2 === 1) return Promise.resolve({ value: "v1", lifetimeMs: ms(60_000) });
        return new Promise((_resolve, reject) => {
          rejectBg = reject;
        });
      }, clock2);
      expect(await cache2.get()).toBe("v1");
      await clock2.advance(ms(40_000)); // remaining = 20_000 > LEAST_LEFT_MS
      expect(await cache2.get()).toBe("v1");
      cache2.rejected((v) => v === "v1");
      rejectBg?.(new Error("bg failure after reject"));
      await flushMicrotasks();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("renewedOnce handles undefined init, aborted body read as doubted, abort right after ready resolves, and 200 acceptance", async () => {
    // 1. init: undefined with 401 and header secret does not throw in isBesideAnother or repeatOf
    const s1 = resolvedSecret("S1", "secret-one");
    const said1: Said[] = [];
    secretRotates(s1, {
      told: (s) => {
        said1.push(s);
      },
      settled: () => Promise.resolve(),
    });
    const res1 = await renewedOnce(
      () =>
        Promise.resolve(() =>
          Promise.resolve({
            response: new Response("denied", { status: 401 }),
            init: undefined,
            sent: [{ secret: s1, value: "secret-one", isHeader: true }],
          }),
        ),
      undefined,
      { mayRepeat: () => true },
    );
    expect(res1.status).toBe(401);

    // 2. 401 whose body stream errors -> unlessLeft returns false -> secret is doubted, NOT refused
    const s2 = resolvedSecret("S2", "secret-two");
    const said2: Said[] = [];
    secretRotates(s2, {
      told: (s) => {
        said2.push(s);
      },
      settled: () => Promise.resolve(),
    });
    const badStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("body read failed"));
      },
    });
    await renewedOnce(
      () =>
        Promise.resolve(() =>
          Promise.resolve({
            response: new Response(badStream, { status: 401 }),
            init: { headers: { authorization: "Bearer secret-two" } },
            sent: [{ secret: s2, value: "secret-two", isHeader: false }],
          }),
        ),
      undefined,
      { mayRepeat: () => false },
    );
    expect(said2).toEqual(["doubted"]);

    // 3. 200 OK with plain body and non-empty sent never triggers a repeat or refusal
    const s3 = resolvedSecret("S3", "secret-three");
    const said3: Said[] = [];
    secretRotates(s3, {
      told: (s) => {
        said3.push(s);
      },
      settled: () => Promise.resolve(),
    });
    let calls3 = 0;
    const okResponse = new Response("ok", { status: 200 });
    const cloneSpy = vi.spyOn(okResponse, "clone");
    const okRes = await renewedOnce(
      () => {
        calls3 += 1;
        return Promise.resolve(() =>
          Promise.resolve({
            response: okResponse,
            init: { headers: { authorization: "Bearer secret-three" } },
            sent: [{ secret: s3, value: "secret-three", isHeader: false }],
          }),
        );
      },
      undefined,
      { mayRepeat: () => true },
    );
    expect(okRes.status).toBe(200);
    expect(calls3).toBe(1);
    expect(said3).toEqual(["accepted"]);
    expect(cloneSpy).not.toHaveBeenCalled();

    // 4. Signal aborts in the microtask between ready(refused) resolving and repeatOf resuming
    const controller = new AbortController();
    let sends = 0;
    let current = "v1";
    const s4 = liveSecret("S4", () => current);
    secretRotates(s4, {
      told: () => undefined,
      settled: () => {
        current = "v2";
        return Promise.resolve();
      },
    });
    const res4 = await renewedOnce(
      (refused) => {
        if (refused !== undefined) {
          const sendSecond = (): Promise<{
            response: Response;
            init: undefined;
            sent: readonly [];
          }> => {
            sends += 1;
            return Promise.resolve({
              response: new Response("ok", { status: 200 }),
              init: undefined,
              sent: [],
            });
          };
          return {
            then<T1 = typeof sendSecond, T2 = never>(
              onfulfilled?: ((value: typeof sendSecond) => T1 | PromiseLike<T1>) | null,
              onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
            ): Promise<T1 | T2> {
              return Promise.resolve(sendSecond).then((value) => {
                const out = onfulfilled ? onfulfilled(value) : (value as T1);
                queueMicrotask(() => {
                  controller.abort();
                });
                return out;
              }, onrejected);
            },
          } satisfies PromiseLike<typeof sendSecond> as Promise<typeof sendSecond>;
        }
        return Promise.resolve(() => {
          sends += 1;
          return Promise.resolve({
            response: new Response("no", { status: 401 }),
            init: { headers: { authorization: "Bearer v1" } },
            sent: [{ secret: s4, value: "v1", isHeader: false }],
          });
        });
      },
      controller.signal,
      { mayRepeat: () => true },
    );
    expect(res4.status).toBe(401);
    expect(sends).toBe(1);
  });

  it("secretRequest prefers timer.signal.reason when fetch throws synchronously after timeout fires", async () => {
    let fireSleep: (() => void) | undefined;
    class SyncTimeoutClock extends Clock {
      override now(): Date {
        return systemClock.now();
      }
      override sleep(): Promise<void> {
        return {
          then<T1 = void, T2 = never>(
            onfulfilled?: (() => T1 | PromiseLike<T1>) | null,
          ): Promise<T1 | T2> {
            fireSleep = () => {
              onfulfilled?.();
            };
            return new Promise<T1 | T2>(() => undefined);
          },
        } satisfies PromiseLike<void> as Promise<void>;
      }
    }
    const syncClock = new SyncTimeoutClock();
    await expect(
      secretRequest({
        fetch: () => {
          fireSleep?.();
          throw new Error("sync boom");
        },
        clock: syncClock,
        signal: new AbortController().signal,
        timeout: seconds(5),
        what: "SyncStore",
        url: "https://store.test/s",
        init: { method: "GET" },
      }),
    ).rejects.toThrow("SyncStore did not answer within 5000 ms");
  });

  it("VaultClient keeps renewable grant when rejected is called with a different token and omits undefined namespace", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const paths: string[] = [];
    const sentNamespaces: boolean[] = [];
    const client = new VaultClient({
      address: new URL("https://vault.test"),
      login: {
        kind: "kubernetes",
        mount: "kubernetes",
        role: "app",
        jwt: () => Promise.resolve("j"),
      },
      fetch: (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        paths.push(url.pathname);
        sentNamespaces.push(new Headers(init?.headers).has("x-vault-namespace"));
        if (url.pathname.endsWith("/renew-self")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                auth: { client_token: "t-1", lease_duration: 60, renewable: true },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ auth: { client_token: "t-1", lease_duration: 60, renewable: true } }),
            { status: 200 },
          ),
        );
      },
      clock,
      timeout: seconds(5),
    });
    const h1 = await client.headers();
    expect("x-vault-namespace" in h1).toBe(false);
    expect(sentNamespaces).toEqual([false]);
    // Rejecting a different token must NOT drop the renewable grant
    client.rejected("other-token");
    await clock.advance(ms(61_000));
    await client.headers();
    expect(paths).toEqual(["/v1/auth/kubernetes/login", "/v1/auth/token/renew-self"]);
    // Rejecting the current token MUST drop the renewable grant so the next call logs in instead of renewing
    client.rejected("t-1");
    await client.headers();
    expect(paths).toEqual([
      "/v1/auth/kubernetes/login",
      "/v1/auth/token/renew-self",
      "/v1/auth/kubernetes/login",
    ]);
  });

  it("s3-answers parses ListBucketResult with attributes and rejects non-ok responses without listing problem", () => {
    const page = listingPageOf(
      {
        status: 200,
        ok: true,
        headers: new Headers(),
        body: Buffer.from(
          '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>',
          "utf8",
        ),
      },
      "p/",
    );
    expect(page).toEqual({ keys: [], next: undefined });

    let err: unknown;
    try {
      listingPageOf(
        { status: 500, ok: false, headers: new Headers(), body: Buffer.from("down", "utf8") },
        "p/",
      );
    } catch (e: unknown) {
      err = e;
    }
    expect(err).toBeInstanceOf(S3RequestError);
    expect((err as Error).message).toBe("S3 LIST failed: HTTP 500");
  });

  it("s3-auth does not redact unrelated headers ending in authorization", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const signer = s3SignerOf({
      auth: {
        kind: "credentials",
        keys: { accessKeyId: "AKIA1234", secretAccessKey: "SECRET1234" },
      },
      secrets: [],
      region: "us-east-1",
      environment: {},
      fetch: () => Promise.resolve(new Response("leaked-custom-auth-val", { status: 500 })),
      clock,
    });
    const signed = {
      headers: {
        authorization: "AWS4-HMAC-SHA256 real",
        "x-custom-authorization": "leaked-custom-auth-val",
      },
      accessKeyId: "AKIA1234",
      sent: [],
    };
    const res = await signer.fetchOf(signed)("https://s3.test/k", { method: "GET" });
    expect(await res.text()).toBe("leaked-custom-auth-val");
  });

  it("S3Client retries at most once and resets idle timeout after response arrives", async () => {
    const clock2 = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const expiredBody = "<Error><Code>ExpiredToken</Code></Error>";
    let fetches = 0;
    let renewedCalls = 0;
    const s1 = liveSecret("S1", () => `v${String(renewedCalls + 1)}`);
    const s2 = liveSecret("S2", () => `k${String(renewedCalls + 1)}`);
    secretRotates(s1, {
      told: () => undefined,
      settled: () =>
        clock2.sleep(ms(600)).then(() => {
          renewedCalls += 1;
        }),
    });
    secretRotates(s2, {
      told: () => undefined,
      settled: () => Promise.resolve(),
    });
    const client2 = new S3Client(
      {
        bucket: "b",
        region: "us-east-1",
        endpoint: "https://s3.test",
        auth: {
          kind: "credentials",
          keys: { accessKeyId: "v1", secretAccessKey: "k1" },
        },
        secrets: [s1, s2],
        commandTimeout: seconds(1),
      },
      clock2,
      () => {
        fetches += 1;
        return clock2.sleep(ms(600)).then(() => new Response(expiredBody, { status: 403 }));
      },
      {},
    );
    const p2 = client2.get("k");
    const p2Assert = expect(p2).rejects.toThrow("S3 GET failed: HTTP 403");
    await flushMicrotasks();
    await clock2.advance(ms(600)); // first response arrives at 600ms (< 1000ms)
    await flushMicrotasks();
    await clock2.advance(ms(600)); // secret renewal settles at 1200ms (> 1000ms total, 600ms since moved())
    await flushMicrotasks();
    await clock2.advance(ms(600)); // second response arrives
    await p2Assert;
    expect(fetches).toBe(2);
    expect(renewedCalls).toBe(1);
  });

  it("UnreadableRecords omits semicolon when check() is called with default empty note", async () => {
    const found = new UnreadableRecords();
    await found.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r1", ids: "i1" })),
    );
    await found.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r2", ids: "i2" })),
    );
    let err: unknown;
    try {
      found.check();
    } catch (e: unknown) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((err as StoreError.UnreadableRecord).ids).toBe("i1, i2");
  });

  it("S3Driver omits sessionToken and IAM timeouts when not provided", () => {
    const credsDriver = S3Driver({
      bucket: "b",
      auth: AwsAuth.credentials({ accessKeyId: secret("AK"), secretAccessKey: secret("SK") }),
    });
    expect("metadataTimeout" in credsDriver.settings).toBe(false);
    expect("exchangeTimeout" in credsDriver.settings).toBe(false);

    const defaultDriver = S3Driver({ bucket: "b" });
    expect("sessionToken" in defaultDriver.settings).toBe(false);
  });

  it("S3Client resets idle timeout after a delayed refusal body stream closes before key renewal", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const expiredBody = Buffer.from("<Error><Code>ExpiredToken</Code></Error>", "utf8");
    let fetches = 0;
    let renewedCalls = 0;
    const s1 = liveSecret("S1", () => `v${String(renewedCalls + 1)}`);
    const s2 = liveSecret("S2", () => `k${String(renewedCalls + 1)}`);
    secretRotates(s1, {
      told: () => undefined,
      settled: () =>
        clock.sleep(ms(600)).then(() => {
          renewedCalls += 1;
        }),
    });
    secretRotates(s2, {
      told: () => undefined,
      settled: () => Promise.resolve(),
    });
    const client = new S3Client(
      {
        bucket: "b",
        region: "us-east-1",
        endpoint: "https://s3.test",
        auth: {
          kind: "credentials",
          keys: { accessKeyId: "v1", secretAccessKey: "k1" },
        },
        secrets: [s1, s2],
        commandTimeout: seconds(1),
      },
      clock,
      () => {
        fetches += 1;
        if (fetches === 1) {
          // Deliver the refusal bytes at t=0 (calling onRead/moved), then hold the stream open
          // for 600ms before closing (read.done does not call onRead/moved).
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(expiredBody);
              void clock.sleep(ms(600)).then(() => {
                controller.close();
              });
            },
          });
          return Promise.resolve(new Response(stream, { status: 403 }));
        }
        return Promise.resolve(new Response("ok-after-renewal", { status: 200 }));
      },
      {},
    );
    const resultPromise = client.get("k");
    await flushMicrotasks(10);
    await clock.advance(ms(600)); // stream closes at t=600ms; moved() resets idle deadline to t=1600ms
    await flushMicrotasks(10);
    await clock.advance(ms(600)); // renewal settles at t=1200ms (> 1000ms since last chunk, < 1000ms since moved())
    await flushMicrotasks(10);
    const body = await resultPromise;
    expect(Buffer.from(body ?? []).toString("utf8")).toBe("ok-after-renewal");
    expect(fetches).toBe(2);
    expect(renewedCalls).toBe(1);
  });
});
