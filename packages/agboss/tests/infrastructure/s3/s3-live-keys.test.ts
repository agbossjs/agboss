/**
 * #1619: the keys of `S3Driver` a cloud store rotates are read at every request; a refusal of them (a 401, `ExpiredToken`)
 * fetches them again and sends the request once more, never after anything else. Every signature is checked by the bucket.
 */
import { describe, expect, it } from "vitest";
import { StoreErrorKind } from "../../../src/core/error-families/store-errors.js";
import { SecretUnavailableError } from "../../../src/environments/secret-runtime.js";
import { fileOf } from "../../../src/testing/contracts/file-contract-support.js";
import { rotating, TestStore } from "../../environments/support/rotating.js";
import { FakeS3 } from "./fake-s3.js";
import { storeOn, urlOf } from "./s3-world.js";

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
  const store = storeOn(fetcher, { accessKeyId, secretAccessKey, sessionToken });
  const rotate = (): void => {
    id.value = "AKIDEXAMPLENEW";
    key.value = "secret-new";
    token.value = "token-new";
  };
  return { ...live, stores: [id, key, token] as const, bucket, sent, store, rotate };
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
    ["AnyCode", 401],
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

  it("a service that wrote the object and then answered 401: the second PUT finds it, one object, the save succeeds", async () => {
    const { store, sent, bucket, rotate, manager } = await world(async (_one, before, real) => {
      const answer = await real();
      return before === 0 ? refusal("AnyCode", 401) : answer;
    });
    rotate();

    await store.save(fileOf());

    expect(sent.slice(0, 2).map((one) => one.method)).toEqual(["PUT", "PUT"]);
    expect([...bucket.objects.keys()].length).toBe(new Set(bucket.objects.keys()).size);
    expect(await store.findBytes(fileOf())).toBeDefined();
    await manager.close();
  });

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

  it("the store has the same keys: sent once, the refusal is the call's", async () => {
    const { store, stores, sent, manager } = await world(() => refusal("ExpiredToken", 400));
    await expect(store.save(fileOf())).rejects.toMatchObject({ status: 400 });
    expect(sent).toHaveLength(1);
    expect(asked(stores)).toEqual([2, 2, 2]);
    await manager.close();
  });

  it.each(["InvalidAccessKeyId", "SignatureDoesNotMatch"])(
    "%s: the keys are fetched again for the next request, this one is not sent twice",
    async (code) => {
      const { store, stores, sent, rotate, manager } = await world((_one, before, real) =>
        before === 0 ? refusal(code, 403) : real(),
      );
      rotate();
      await expect(store.save(fileOf())).rejects.toMatchObject({ status: 403 });
      expect(sent).toHaveLength(1);
      expect(asked(stores)).toEqual([2, 2, 2]);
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
