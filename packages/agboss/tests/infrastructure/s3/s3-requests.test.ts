/**
 * #1400: what the S3 client sends and to whom: never past a redirect, never under a prefix the URL would change, never
 * for longer than the driver's `commandTimeout`; and what a refused role says of itself.
 */
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { StoreErrorKind } from "../../../src/core/error-families/store-errors.js";
import { StoreOutcomeSource } from "../../../src/infrastructure/store-call-timeout.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { fileOf, NINE, ofText } from "../../../src/testing/contracts/file-contract-support.js";
import { seconds } from "../../../src/units/index.js";
import { FakeS3 } from "./fake-s3.js";
import { gate, RUN, storeOn, TENANT, urlOf } from "./s3-world.js";

const FILE = fileOf({ ...RUN, fileId: "run-1.0", ...ofText("PASSPORT") });

const listening = async (listener: RequestListener): Promise<{ server: Server; url: string }> => {
  const server = createServer(listener);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
};

describe("#1400: a redirect", () => {
  it("is a failure with its status: the other origin gets no request, so no session token and no byte", async () => {
    const got: string[] = [];
    const other = await listening((request, response) => {
      got.push(String(request.url));
      response.end();
    });
    const first = await listening((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(307, { location: `${other.url}${String(request.url)}` }).end();
      });
    });
    try {
      const store = storeOn(fetch, { endpoint: first.url, sessionToken: "SESSION" });

      await expect(store.save(FILE)).rejects.toMatchObject({ operation: "PUT", status: 307 });
      await expect(store.eraseData(TENANT)).rejects.toMatchObject({ status: 307 });
      await expect(store.findBytes(FILE)).rejects.toMatchObject({ operation: "GET", status: 307 });
    } finally {
      other.server.close();
      first.server.close();
    }
    expect(got).toEqual([]);
  });
});

describe("#1400: the driver's prefix", () => {
  for (const prefix of [
    "app#1/",
    "app?1/",
    "app%2F1/",
    "100%/",
    "a/../b/",
    "./a/",
    "a\\b/",
    "a\n/",
  ])
    it(`${JSON.stringify(prefix)} is refused at start: its keys would not be the ones a listing asks for`, () => {
      const made = () => storeOn(new FakeS3().fetcher, { prefix });

      expect(made).toThrow(ConfigError.Option);
      expect(made).toThrow(/S3 prefix/);
    });

  for (const prefix of ["app/files/", "team=a/", "a b+c/", "файлы/", "a.b/..c/"])
    it(`${JSON.stringify(prefix)} saves, lists and erases`, async () => {
      const bucket = new FakeS3();
      const store = storeOn(bucket.fetcher, { prefix });

      await store.save(FILE);
      expect([...bucket.objects.keys()].every((key) => key.startsWith(prefix))).toBe(true);

      expect((await store.eraseData(TENANT)).erased).toEqual({ files: 1 });
      expect(bucket.objects.size).toBe(0);
    });

  it("a space in it is asked for as %20, what the signature is made of", async () => {
    const asked: string[] = [];
    const bucket = new FakeS3();
    const fetcher: typeof fetch = (input, init) => {
      asked.push(urlOf(input).search);
      return bucket.fetcher(input, init);
    };

    await storeOn(fetcher, { prefix: "a b/" }).eraseData(TENANT);

    expect(asked.some((search) => search.includes("a%20b"))).toBe(true);
    expect(asked.join("")).not.toContain("+");
  });
});

describe("#1400: S3Driver's commandTimeout", () => {
  /** A bucket that never answers, or whose body never ends, and whether each request was told to stop. */
  function stalled(answer: () => Promise<Response>) {
    const signals: (AbortSignal | null | undefined)[] = [];
    const asked = gate();
    const fetcher: typeof fetch = (_input, init) => {
      signals.push(init?.signal);
      asked.open();
      return answer();
    };
    return { fetcher, signals, asked: asked.opened };
  }

  const NEVER: readonly (readonly [string, () => Promise<Response>])[] = [
    ["a request with no answer", () => new Promise<Response>(() => undefined)],
    ["an answer whose body never ends", () => Promise.resolve(new Response(new ReadableStream()))],
  ];

  for (const [what, answer] of NEVER)
    it(`ends ${what}: StoreError.CallTimeout of the store's own command, the request told to stop`, async () => {
      const clock = new VirtualClock(NINE);
      const { fetcher, signals, asked } = stalled(answer);
      const read = storeOn(fetcher, { commandTimeout: seconds(3) }, clock).findBytes(FILE);
      const failed = expect(read).rejects.toMatchObject({
        kind: StoreErrorKind.CallTimeout,
        source: StoreOutcomeSource.Command,
        operation: "GET",
        timeout: seconds(3),
      });
      await asked;

      await clock.advance(seconds(3));

      await failed;
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
    });

  it("does not touch a request that ends in time, and without it each request carries the default bound", async () => {
    const clock = new VirtualClock(NINE);
    const bucket = new FakeS3();
    await storeOn(bucket.fetcher, { commandTimeout: seconds(3) }, clock).save(FILE);
    await clock.advance(seconds(60));
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetcher: typeof fetch = (input, init) => {
      signals.push(init?.signal);
      return bucket.fetcher(input, init);
    };

    expect(await storeOn(fetcher, {}, clock).findBytes(FILE)).toEqual(FILE.bytes);

    await clock.advance(seconds(120));
    expect(signals.map((signal) => signal?.aborted)).toEqual([false]);
  });
});
