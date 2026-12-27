/**
 * Direct unit tests killing surviving mutants in S3 answers, transfer, file location, auth, client, driver, and RecordPauses (#1400, #1618).
 */
import { describe, expect, it, vi } from "vitest";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { S3Driver } from "../../../src/storage/s3-driver.js";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { env } from "../../../src/environments/env-readers.js";
import { resolvedSecret, secret } from "../../../src/environments/secret.js";
import { secretRotates } from "../../../src/environments/secret-verdicts.js";
import { RecordPauses } from "../../../src/infrastructure/record-pauses.js";
import {
  checkedDelete,
  listingPageOf,
  S3RequestError,
  type S3Answer,
} from "../../../src/infrastructure/s3/s3-answers.js";
import { S3Client } from "../../../src/infrastructure/s3/s3-client.js";
import { locationOf } from "../../../src/infrastructure/s3/s3-file-location.js";
import { answerOf, uploadOf } from "../../../src/infrastructure/s3/s3-transfer.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, ms } from "../../../src/units/index.js";

const answer = (status: number, body: string, headers: Record<string, string> = {}): S3Answer => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers(headers),
  body: Buffer.from(body, "utf8"),
});

describe("#1400: s3-answers", () => {
  it("formats S3RequestError without problem cleanly and parses XML entities including max codepoint and invalid entities", () => {
    expect(new S3RequestError({ operation: "GET", status: 500 }).message).toBe(
      "S3 GET failed: HTTP 500",
    );
    expect(new S3RequestError({ operation: "GET", status: 500, problem: "bad" }).message).toBe(
      "S3 GET failed: HTTP 500 (bad)",
    );

    const xml =
      "<ListBucketResult>" +
      "<Contents><Key>p/&gt;&quot;&apos;&amp;&#x10ffff;</Key></Contents>" +
      "<IsTruncated>false</IsTruncated>" +
      "</ListBucketResult>";
    const page = listingPageOf(answer(200, xml), "p/");
    expect(page.keys).toEqual([`p/>"'&${String.fromCodePoint(0x10ffff)}`]);
    expect(page.next).toBeUndefined();

    // unknown entity rejected
    expect(() =>
      listingPageOf(
        answer(
          200,
          "<ListBucketResult><Contents><Key>p/&bogus;</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(/not a whole listing/u);

    // bad entity prefix/suffix rejected
    expect(() =>
      listingPageOf(
        answer(
          200,
          "<ListBucketResult><Contents><Key>p/&x#12;</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(/not a whole listing/u);

    // codepoint above 0x10ffff rejected
    expect(() =>
      listingPageOf(
        answer(
          200,
          "<ListBucketResult><Contents><Key>p/&#x110000;</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(/not a whole listing/u);

    // non-ok response throws S3RequestError
    expect(() => listingPageOf(answer(500, "err"), "p/")).toThrow(S3RequestError);

    // key outside prefix rejected with exact problem message
    expect(() =>
      listingPageOf(
        answer(
          200,
          "<ListBucketResult><Contents><Key>other/k</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(/not under the prefix asked for/u);

    // truncated listing requires both <IsTruncated>true</IsTruncated> and non-empty next token
    expect(() =>
      listingPageOf(
        answer(
          200,
          "<ListBucketResult><Contents><Key>p/1</Key></Contents><IsTruncated>false_no</IsTruncated><NextContinuationToken>tok</NextContinuationToken></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(/not a whole listing/u);

    expect(() =>
      listingPageOf(
        answer(
          200,
          "<ListBucketResult><Contents><Key>p/1</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken></NextContinuationToken></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(/not a whole listing/u);

    // <ListBucketResultX> and <ContentsX> are not valid tags
    expect(() =>
      listingPageOf(
        answer(200, "<ListBucketResultX><IsTruncated>false</IsTruncated></ListBucketResultX>"),
        "p/",
      ),
    ).toThrow(/not a whole listing/u);

    // checkedDelete allows 404, throws on 500
    expect(() => {
      checkedDelete(answer(404, ""));
    }).not.toThrow();
    expect(() => {
      checkedDelete(answer(500, ""));
    }).toThrow(S3RequestError);
  });
});

describe("#1400: s3-transfer", () => {
  it("keeps body <= 64KiB inline, streams larger bodies closing cleanly at exact byteLength, and reports moved on answerOf", async () => {
    const moved = vi.fn();
    const exactPiece = new Uint8Array(64 * 1024);
    const inline = uploadOf({ method: "PUT" }, exactPiece, moved);
    expect(inline.body).toBeInstanceOf(Buffer);

    const twoPieces = new Uint8Array(64 * 1024 * 2);
    const streamed = uploadOf({ method: "PUT" }, twoPieces, moved);
    expect(streamed.body).toBeInstanceOf(ReadableStream);
    const reader = (streamed.body as ReadableStream<Uint8Array>).getReader();
    let total = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
    }
    expect(total).toBe(twoPieces.byteLength);
    expect(moved).toHaveBeenCalledTimes(2);

    const movedAnswer = vi.fn();
    const got = await answerOf(Promise.resolve(new Response("hello")), movedAnswer);
    expect(got.ok).toBe(true);
    expect(Buffer.from(got.body).toString("utf8")).toBe("hello");
    expect(movedAnswer).toHaveBeenCalled();
  });
});

describe("#1400: s3-file-location & S3Driver", () => {
  it("handles non-string optional settings, sessionToken omission, and iam metadata timeout omission", () => {
    const loc = locationOf({
      kind: "s3",
      bucket: "b",
      region: "us-east-1",
      awsAuth: "iam",
      metadataTimeout: "not-a-number",
      roleArn: 123,
    });
    expect(loc.auth.kind).toBe("iam");
    if (loc.auth.kind === "iam") {
      expect(loc.auth.roleArn).toBeUndefined();
      expect(loc.auth.metadataTimeout).toBeUndefined();
    }

    const driverNoToken = S3Driver({
      bucket: "b",
      region: "us-east-1",
      accessKeyId: secret("AK"),
      secretAccessKey: secret("SK"),
    });
    expect("sessionToken" in driverNoToken.settings).toBe(false);

    const driverWithToken = S3Driver({
      bucket: "b",
      region: "us-east-1",
      accessKeyId: secret("AK"),
      secretAccessKey: secret("SK"),
      sessionToken: secret("ST"),
    });
    expect("sessionToken" in driverWithToken.settings).toBe(true);

    const driverWithIam = S3Driver({
      bucket: "b",
      region: "us-east-1",
      auth: AwsAuth.iam({ roleArn: env("ROLE_ARN"), metadataTimeout: ms(1500) }),
    });
    expect(driverWithIam.settings.awsAuth).toBe("iam");
    expect(driverWithIam.settings.metadataTimeout).toBe(1500);
  });
});

describe("#1400: RecordPauses", () => {
  it("does not pause when longest is undefined, respects most limit, and keeps retrying previously met entries", async () => {
    const clock = new VirtualClock();
    const pauses = new RecordPauses(clock, "item", 1);

    const unpaused = pauses.look(undefined);
    await expect(
      unpaused.past("a", () =>
        Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a" })),
      ),
    ).resolves.toBeUndefined();
    expect(() => {
      unpaused.end();
    }).toThrow(StoreError.UnreadableRecord);

    // first failure fills most=1
    const first = pauses.look(minutes(10));
    await first.past("a", () =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a" })),
    );
    await first.past("b", () =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "b" })),
    );
    expect(() => {
      first.end();
    }).toThrow(StoreError.UnreadableRecord);

    // "a" is paused; "b" was not stored because most=1 so it is retried immediately
    const second = pauses.look(minutes(10));
    const bCalls = vi.fn(() => Promise.resolve("ok"));
    const aCalls = vi.fn(() => Promise.resolve("ok"));
    expect(await second.past("a", aCalls)).toBeUndefined();
    expect(await second.past("b", bCalls)).toEqual({ value: "ok" });
    expect(aCalls).not.toHaveBeenCalled();
    expect(bCalls).toHaveBeenCalledOnce();
    expect(() => {
      second.end();
    }).toThrow(/1 met before and left alone/u);
  });
});

describe("#1400, #1618: S3Client & s3-auth edges", () => {
  it("handles trailing slashes on endpoint, AWS default virtual-host URL, metadata headers, range, 416, and self-pointing continuation token", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetchMock: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url.includes("list-type=2") && url.includes("max-keys=1"))
        return Promise.resolve(
          new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>", {
            status: 200,
          }),
        );
      if (url.includes("list-type=2"))
        return Promise.resolve(
          new Response(
            "<ListBucketResult><Contents><Key>p/1</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>",
            { status: 200 },
          ),
        );
      if (seen.at(-1)?.headers.get("range") === "bytes=0-3")
        return Promise.resolve(new Response("", { status: 416 }));
      return Promise.resolve(new Response("ok", { status: 200 }));
    };

    const ak = resolvedSecret("AK", "AKIAEXAMPLE12345");
    const sk = resolvedSecret("SK", "SECRETEXAMPLE123456789");
    const accepted: string[] = [];
    secretRotates(ak, {
      told: (said, val) => {
        if (said === "accepted" && val !== undefined) accepted.push(val);
      },
      settled: () => Promise.resolve(),
    });

    const client = new S3Client(
      {
        bucket: "my-bucket",
        region: "us-east-1",
        endpoint: "https://s3.local///",
        auth: {
          kind: "credentials",
          keys: { accessKeyId: "AKIAEXAMPLE12345", secretAccessKey: "SECRETEXAMPLE123456789" },
        },
        secrets: [ak, sk],
        commandTimeout: ms(5_000),
      },
      new VirtualClock(),
      fetchMock,
    );

    await client.putIfAbsent("k", Buffer.from("data"), { "user-tag": "v1" });
    expect(seen[0]?.url).toBe("https://s3.local/my-bucket/k");
    expect(seen[0]?.headers.get("x-amz-meta-user-tag")).toBe("v1");
    expect(seen[0]?.headers.get("content-type")).toBe("application/octet-stream");
    expect(accepted).toContain("AKIAEXAMPLE12345");

    const empty = await client.get("k", 4);
    expect(empty?.byteLength).toBe(0);
    expect(seen[1]?.headers.get("range")).toBe("bytes=0-3");

    await client.ping();
    expect(seen[2]?.url).toBe("https://s3.local/my-bucket?list-type=2&max-keys=1");

    const collect = async (): Promise<string[]> => {
      const out: string[] = [];
      for await (const key of client.keys("p/", "after-0")) out.push(key);
      return out;
    };
    await expect(collect()).rejects.toThrow(/names its own page as the next/u);
    expect(seen[3]?.url).toContain("start-after=after-0");

    // default AWS virtual-host URL when endpoint is undefined
    const awsSeen: string[] = [];
    const awsClient = new S3Client(
      {
        bucket: "my-bucket",
        region: "eu-west-1",
        auth: {
          kind: "credentials",
          keys: { accessKeyId: "AKIAEXAMPLE12345", secretAccessKey: "SECRETEXAMPLE123456789" },
        },
      },
      new VirtualClock(),
      (input) => {
        awsSeen.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(new Response("ok", { status: 200 }));
      },
    );
    await awsClient.get("hello");
    expect(awsSeen[0]).toBe("https://my-bucket.s3.eu-west-1.amazonaws.com/hello");
  });
});
