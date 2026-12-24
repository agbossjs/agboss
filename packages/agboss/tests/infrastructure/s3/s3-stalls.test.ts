/**
 * #1400: how long a request of the S3 driver may hang. `commandTimeout` (a minute by default) ends one on which nothing
 * moves; one that moves, however slowly, goes on: a large file over a slow link is no stall.
 */
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { StoreErrorKind } from "../../../src/core/error-families/store-errors.js";
import { SystemClock } from "../../../src/infrastructure/clock.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { fileOf, NINE } from "../../../src/testing/contracts/file-contract-support.js";
import { minutes, seconds, type Milliseconds } from "../../../src/units/index.js";
import { FakeS3 } from "./fake-s3.js";
import { gate, OWNER, RUN, storeOn, urlOf } from "./s3-world.js";

const LARGE = fileOf({ ...RUN, fileId: "run-1.0", bytes: new Uint8Array(1_000_000).fill(7) });

/** The body of a request read a piece at a time, `before` each piece. */
async function readSlowly(
  body: RequestInit["body"],
  before: (piece: number) => Promise<void>,
): Promise<Uint8Array> {
  const reader = new Response(body ?? null).body?.getReader();
  const pieces: Uint8Array[] = [];
  for (let piece = 0; ; piece += 1) {
    await before(piece);
    const read = await reader?.read();
    if (read?.value === undefined) return new Uint8Array(Buffer.concat(pieces));
    pieces.push(read.value);
  }
}

const isFilePut = (input: Parameters<typeof fetch>[0], init: RequestInit | undefined): boolean =>
  init?.method === "PUT" && urlOf(input).pathname.includes("/agboss-a2a-files/files/");

const timedOut = (operation: string, timeout: Milliseconds) => ({
  kind: StoreErrorKind.CallTimeout,
  operation,
  timeout,
});

describe("#1400: a request nothing moves on", () => {
  it("ends after a minute when no commandTimeout is given: an erasure fails, it does not hang", async () => {
    const clock = new VirtualClock(NINE);
    const asked = gate();
    const silent: typeof fetch = () => {
      asked.open();
      return new Promise<Response>(() => undefined);
    };
    let isOver = false;
    const erased = storeOn(silent, {}, clock).eraseData(OWNER);
    const failed = expect(
      erased.finally(() => {
        isOver = true;
      }),
    ).rejects.toMatchObject(timedOut("PUT", minutes(1)));
    await asked.opened;

    await clock.advance(seconds(59));
    expect(isOver).toBe(false);
    await clock.advance(seconds(1));

    await failed;
  });

  it("an upload of 1 MB that takes a piece every 50 s goes through, past the minute many times", async () => {
    const clock = new VirtualClock(NINE);
    const bucket = new FakeS3();
    let pieces = 0;
    const slow: typeof fetch = async (input, init) => {
      if (!isFilePut(input, init)) return bucket.fetcher(input, init);
      const body = await readSlowly(init?.body, async (piece) => {
        pieces = piece;
        await clock.advance(seconds(50));
      });
      return bucket.fetcher(input, { ...init, body: Buffer.from(body) });
    };

    await storeOn(slow, {}, clock).save(LARGE);

    expect(pieces).toBeGreaterThan(10);
    expect(await storeOn(bucket.fetcher).findBytes(LARGE)).toEqual(LARGE.bytes);
  });

  it("an upload whose server stops taking pieces ends commandTimeout after the last one", async () => {
    const clock = new VirtualClock(NINE);
    const bucket = new FakeS3();
    const stuck = gate();
    const stalling: typeof fetch = async (input, init) => {
      if (!isFilePut(input, init)) return bucket.fetcher(input, init);
      await readSlowly(init?.body, async (piece) => {
        if (piece < 3) {
          await clock.advance(seconds(4));
          return;
        }
        stuck.open();
        await new Promise<void>(() => undefined);
      });
      return new Response("");
    };
    const saved = storeOn(stalling, { commandTimeout: seconds(5) }, clock).save(LARGE);
    const failed = expect(saved).rejects.toMatchObject(timedOut("PUT", seconds(5)));
    await stuck.opened;

    await clock.advance(seconds(5));

    await failed;
  });

  it("a download that brings a piece every 4 s goes through, one that stops ends 5 s after the last", async () => {
    const clock = new VirtualClock(NINE);
    const bucket = new FakeS3();
    await storeOn(bucket.fetcher).save(LARGE);
    const stuck = gate();
    const dripping =
      (stopsAt: number): typeof fetch =>
      async (input, init) => {
        const whole = new Uint8Array(await (await bucket.fetcher(input, init)).arrayBuffer());
        let at = 0;
        const body = new ReadableStream<Uint8Array>(
          {
            pull: async (to) => {
              if (at / 200_000 >= stopsAt) {
                stuck.open();
                await new Promise<void>(() => undefined);
              }
              await clock.advance(seconds(4));
              to.enqueue(whole.subarray(at, at + 200_000));
              at += 200_000;
              if (at >= whole.byteLength) to.close();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body);
      };
    const commandTimeout = seconds(5);

    const bytes = await storeOn(dripping(99), { commandTimeout }, clock).findBytes(LARGE);
    expect(bytes).toEqual(LARGE.bytes);

    const cut = storeOn(dripping(2), { commandTimeout }, clock).findBytes(LARGE);
    const failed = expect(cut).rejects.toMatchObject(timedOut("GET", commandTimeout));
    await stuck.opened;
    await clock.advance(seconds(5));
    await failed;
  });
});

describe("#1400: what a file's upload is on the wire", () => {
  /** An S3 that keeps nothing: it answers `status` to each PUT once it has read it. */
  async function served(
    status: number,
    work: (endpoint: string) => Promise<void>,
  ): Promise<readonly { readonly headers: IncomingHttpHeaders; readonly size: number }[]> {
    const puts: { headers: IncomingHttpHeaders; size: number }[] = [];
    const server = createServer((request, response) => {
      let size = 0;
      request.on("data", (piece: Uint8Array) => {
        size += piece.byteLength;
      });
      request.on("end", () => {
        if (request.url?.includes("/files/agboss-a2a-files/files/") === true) {
          puts.push({ headers: request.headers, size });
          response.statusCode = status;
        }
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await work(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
    return puts;
  }

  it("is sent with its length, not chunked, which S3 refuses", async () => {
    const puts = await served(200, async (endpoint) => {
      await storeOn(fetch, { endpoint }, new SystemClock()).save(LARGE);
    });

    expect(puts).toHaveLength(1);
    const [put] = puts;
    expect(put?.size).toBeGreaterThan(LARGE.bytes.byteLength);
    expect(put?.headers["content-length"]).toBe(String(put?.size));
    expect(put?.headers["transfer-encoding"]).toBeUndefined();
  });

  it("a server's 401 is its status, not a failure of the fetch", async () => {
    await served(401, async (endpoint) => {
      await expect(
        storeOn(fetch, { endpoint }, new SystemClock()).save(LARGE),
      ).rejects.toMatchObject({ operation: "PUT", status: 401 });
    });
  });
});
