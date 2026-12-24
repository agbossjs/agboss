/**
 * #1619: the keys of `S3Driver` a cloud store rotates are read at every request; a refusal of them as expired (`ExpiredToken`,
 * `InvalidToken`) fetches them again and sends the request once more, never after anything else: a file erased meanwhile stays
 * erased. Every signature is checked by the bucket.
 */
import { describe, expect, it, vi } from "vitest";
import { StoreErrorKind } from "../../../src/core/error-families/store-errors.js";
import { SecretUnavailableError } from "../../../src/environments/secret-runtime.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { fileOf, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { seconds } from "../../../src/units/index.js";
import { rotating, TestStore } from "../../environments/support/rotating.js";
import { FakeS3 } from "./fake-s3.js";
import { PlainBucket } from "./s3-bucket.js";
import { gate, PREFIX, RUN, SCOPES, storeOn, urlOf } from "./s3-world.js";

interface Sent {
  readonly method: string;
  readonly body: unknown;
}

/** A file store whose keys the secret stores hold as the first pair, with a bucket that accepts both; `front` answers in its place. */
async function world(
  front?: (
    sent: Sent,
    before: number,
    real: () => Promise<Response>,
  ) => Promise<Response> | Response,
  more: Readonly<Record<string, unknown>> = {},
) {
  const [id, key, token] = [
    new TestStore("AKIDEXAMPLEOLD"),
    new TestStore("secret-old"),
    new TestStore("token-old"),
  ];
  const bucket = new FakeS3();
  bucket.keys.set("AKIDEXAMPLEOLD", { secretAccessKey: "secret-old", sessionToken: "token-old" });
  bucket.keys.set("AKIDEXAMPLENEW", { secretAccessKey: "secret-new", sessionToken: "token-new" });
  const live = await rotating([
    ["id", id],
    ["key", key],
    ["token", token],
  ]);
  const [accessKeyId, secretAccessKey, sessionToken] = live.secrets;
  const sent: Sent[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const one = { method: init?.method ?? "", body: init?.body };
    const before = sent.push(one) - 1;
    const real = () => bucket.fetcher(input, init);
    return front === undefined ? real() : front(one, before, real);
  };
  const calls = new VirtualClock(NINE);
  const store = storeOn(fetcher, { accessKeyId, secretAccessKey, sessionToken, ...more }, calls);
  const rotate = (): void => {
    id.value = "AKIDEXAMPLENEW";
    key.value = "secret-new";
    token.value = "token-new";
  };
  return { ...live, stores: [id, key, token] as const, bucket, sent, store, calls, rotate };
}

const asked = (stores: readonly TestStore[]): number[] => stores.map((one) => one.asked);
const refusal = (code: string, status: number, text = ""): Response =>
  new Response(`<Error><Code>${code}</Code><Message>${text}</Message></Error>`, { status });

describe("#1619: S3 keys held in secrets are live", () => {
  it("keys rotated by their interval sign the next request, with no refusal", async () => {
    const { store, clock, bucket, rotate, manager } = await world();
    await store.save(fileOf());
    const before = bucket.callers.length;
    rotate();
    await clock.advance(60_000 as never);

    expect(await store.findBytes(fileOf())).toBeDefined();

    expect(new Set(bucket.callers.slice(0, before))).toEqual(new Set(["AKIDEXAMPLEOLD"]));
    expect(new Set(bucket.callers.slice(before))).toEqual(new Set(["AKIDEXAMPLENEW"]));
    await manager.close();
  });

  it.each([
    ["ExpiredToken", 400],
    ["ExpiredToken", 403],
    ["InvalidToken", 400],
    ["ExpiredToken", 401],
  ])(
    "%s with a %i: the keys are fetched again and the same request goes once more",
    async (code, status) => {
      const { store, stores, sent, bucket, rotate, manager } = await world((_one, before, real) =>
        before === 0 ? refusal(code, status) : real(),
      );
      rotate();

      await store.save(fileOf());

      const [first, second] = sent;
      expect(first?.method).toBe("PUT");
      expect(second?.method).toBe("PUT");
      expect(second?.body).toEqual(first?.body);
      expect(new Set(bucket.callers)).toEqual(new Set(["AKIDEXAMPLENEW"]));
      expect(asked(stores)).toEqual([2, 2, 2]);
      await manager.close();
    },
  );

  it.each(SCOPES)(
    "a file stored, its answer lost behind a 401, and erased by %s erasure before the keys are fetched stays erased",
    async (_name, target) => {
      const bucket = new PlainBucket();
      const id = new TestStore("AKIDEXAMPLEOLD");
      const key = new TestStore("secret-old");
      const { manager, secrets } = await rotating([
        ["id", id],
        ["key", key],
      ]);
      id.value = "AKIDEXAMPLENEW";
      key.value = "secret-new";
      let puts = 0;
      const store = storeOn(
        async (input, init) => {
          const answer = await bucket.fetcher(input, init);
          if (init?.method !== "PUT" || !urlOf(input).pathname.includes(`${PREFIX}files/`))
            return answer;
          puts += 1;
          await storeOn(bucket.fetcher).eraseData(target);
          expect(bucket.holding("PASSPORT")).toBe(0);
          return new Response("who are you", { status: 401 });
        },
        { accessKeyId: secrets[0], secretAccessKey: secrets[1], sessionToken: undefined },
      );

      await expect(
        store.save(fileOf({ ...RUN, fileId: "f-1", ...ofText("PASSPORT") })),
      ).rejects.toMatchObject({ operation: "PUT", status: 401 });

      expect(puts).toBe(1);
      expect(bucket.holding("PASSPORT")).toBe(0);
      expect([id.asked, key.asked]).toEqual([2, 2]);
      await manager.close();
    },
  );

  it("refused twice: two requests, never a third", async () => {
    const { store, stores, sent, rotate, manager } = await world((_one, before) => {
      stores[0].value = `AKID${String(before)}`;
      return refusal("ExpiredToken", 400);
    });
    rotate();
    await expect(store.save(fileOf())).rejects.toMatchObject({ operation: "PUT", status: 400 });
    expect(sent).toHaveLength(2);
    await manager.close();
  });

  it("the wait for the secret store ends with the driver's limit, counted from the answer: the refusal is the call's", async () => {
    const answered = gate();
    const { store, stores, sent, calls, rotate, manager } = await world(
      async () => {
        await answered.opened;
        return refusal("ExpiredToken", 400);
      },
      { commandTimeout: seconds(3) },
    );
    rotate();
    const silent = gate();
    for (const one of stores) one.gate = silent.opened;
    let outcome: unknown;
    const save = store.save(fileOf()).catch((error: unknown) => {
      outcome = error;
    });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    await calls.advance(seconds(2));
    answered.open();
    await vi.waitFor(() => {
      expect(asked(stores)).toEqual([2, 2, 2]);
    });
    // 4 s since the request went, 2 s since its answer
    await calls.advance(seconds(2));
    expect(outcome).toBeUndefined();

    await calls.advance(seconds(1));
    await vi.waitFor(() => {
      expect(outcome).toMatchObject({ operation: "PUT", status: 400 });
    });

    expect(sent).toHaveLength(1);
    silent.open();
    await save;
    await manager.close();
  });

  it("the second request has a limit of its own", async () => {
    const { store, sent, calls, rotate, manager } = await world(
      (_one, before) =>
        before === 0 ? refusal("ExpiredToken", 400) : new Promise<Response>(() => undefined),
      { commandTimeout: seconds(3) },
    );
    rotate();
    const failed = expect(store.save(fileOf())).rejects.toMatchObject({
      kind: StoreErrorKind.CallTimeout,
    });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(2);
    });

    await calls.advance(seconds(3));

    await failed;
    await manager.close();
  });

  it("a file sent as a stream goes once more whole, signed with the new keys", async () => {
    const streams: ReadableStream[] = [];
    const { store, bucket, rotate, manager } = await world(async (one, _before, real) => {
      if (!(one.body instanceof ReadableStream)) return real();
      if (streams.push(one.body) > 1) return real();
      // the first request takes its stream to the end
      await new Response(one.body).arrayBuffer();
      return refusal("ExpiredToken", 400);
    });
    rotate();
    const text = Array.from({ length: 30_000 }, (_, at) => String(at)).join(" ");
    const file = fileOf(ofText(text));

    await store.save(file);

    expect(streams).toHaveLength(2);
    expect(streams[1]).not.toBe(streams[0]);
    // the index entry before the file went with the old keys
    expect(bucket.callers[0]).toBe("AKIDEXAMPLEOLD");
    expect(new Set(bucket.callers.slice(1))).toEqual(new Set(["AKIDEXAMPLENEW"]));
    const kept = await store.findBytes(file);
    expect(new TextDecoder().decode(kept?.bytes)).toBe(text);
    await manager.close();
  });

  it("the store has the same keys: sent once, the refusal is the call's", async () => {
    const { store, stores, sent, manager } = await world(() => refusal("ExpiredToken", 400));
    await expect(store.save(fileOf())).rejects.toMatchObject({ status: 400 });
    expect(sent).toHaveLength(1);
    expect(asked(stores)).toEqual([2, 2, 2]);
    await manager.close();
  });

  it.each([
    ["InvalidAccessKeyId", 403],
    ["SignatureDoesNotMatch", 403],
    ["AnyCode", 401],
  ])(
    "%s with a %i: the keys are fetched again for the next request, this one is not sent twice",
    async (code, status) => {
      const { store, stores, sent, bucket, rotate, manager } = await world((_one, before, real) =>
        before === 0 ? refusal(code, status) : real(),
      );
      rotate();
      await expect(store.save(fileOf())).rejects.toMatchObject({ status });
      expect(sent).toHaveLength(1);
      await vi.waitFor(() => {
        expect(asked(stores)).toEqual([2, 2, 2]);
      });
      await new Promise((resolve) => setImmediate(resolve));
      await store.save(fileOf());
      expect(new Set(bucket.callers)).toEqual(new Set(["AKIDEXAMPLENEW"]));
      await manager.close();
    },
  );

  it.each<[string, () => Response | Promise<Response>]>([
    ["AccessDenied", () => refusal("AccessDenied", 403)],
    ["a 500", () => refusal("ExpiredToken", 500)],
    ["a 503", () => refusal("SlowDown", 503)],
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
  ])("%s is never sent again and asks the secret stores nothing", async (_name, answer) => {
    const { store, stores, sent, rotate, manager } = await world(answer);
    rotate();
    await expect(store.save(fileOf())).rejects.toBeInstanceOf(Error);
    expect(sent).toHaveLength(1);
    expect(asked(stores)).toEqual([1, 1, 1]);
    await manager.close();
  });

  it("refused keys the secret store cannot renew are not used: StoreError.CredentialsUnavailable, nothing sent", async () => {
    const { store, stores, sent, manager } = await world(() => refusal("ExpiredToken", 400));
    for (const one of stores) one.isDown = true;
    await store.save(fileOf()).catch(() => undefined);

    const failure = await store.save(fileOf()).catch((error: unknown) => error);

    expect(failure).toMatchObject({ kind: StoreErrorKind.CredentialsUnavailable });
    expect((failure as Error).cause).toBeInstanceOf(SecretUnavailableError);
    expect(String(failure)).not.toMatch(/AKIDEXAMPLEOLD|secret-old|token-old/);
    expect(sent).toHaveLength(1);
    await manager.close();
  });

  it("keys given as plain secrets are as before: a refusal is the call's, sent once", async () => {
    let sent = 0;
    const store = storeOn(() => {
      sent += 1;
      return Promise.resolve(refusal("ExpiredToken", 400));
    });
    await expect(store.save(fileOf())).rejects.toMatchObject({ status: 400 });
    expect(sent).toBe(1);
  });

  it("an answer, or a failure of the transport, that quotes the keys comes back without them", async () => {
    const { s3SignerOf } = await import("../../../src/infrastructure/s3/s3-auth.js");
    const { secrets, clock, manager } = await world();
    const [accessKeyId, secretAccessKey, sessionToken] = secrets.map((one) => one.reveal());
    const signer = s3SignerOf({
      auth: {
        kind: "credentials",
        keys: {
          accessKeyId: accessKeyId ?? "",
          secretAccessKey: secretAccessKey ?? "",
          sessionToken,
        },
      },
      secrets,
      region: "eu-test-1",
      environment: {},
      clock,
      fetch: (_input, init) => {
        const quoted = [...new Headers(init?.headers).values(), "secret-old"].join(" ");
        return init?.method === "HEAD"
          ? Promise.reject(new Error(quoted))
          : Promise.resolve(refusal("SignatureDoesNotMatch", 403, quoted));
      },
    });
    const url = urlOf("http://s3.test/files/a");
    const signed = await signer.sign({ method: "GET", url, headers: {} });

    const answer = await signer.fetchOf(signed)(url, { headers: signed.headers });

    const text = await answer.text();
    expect(text).toContain("[key]");
    expect(text).toContain("SignatureDoesNotMatch");
    expect(text).not.toMatch(/AKIDEXAMPLEOLD|secret-old|token-old|Signature=/);
    const thrown = await signer
      .fetchOf(signed)(url, { method: "HEAD", headers: signed.headers })
      .catch((error: unknown) => String(error));
    expect(thrown).toContain("[key]");
    expect(thrown).not.toMatch(/AKIDEXAMPLEOLD|secret-old|token-old|Signature=/);
    await manager.close();
  });
});
