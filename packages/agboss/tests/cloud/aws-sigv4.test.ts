/** #1618 AC1: SigV4 against AWS's published test vectors, header and presigned query. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  amzDateOf,
  presignAwsUrl,
  signAwsRequest,
  type QueryParameters,
} from "../../src/cloud/aws-sigv4.js";

interface Vector {
  readonly name: string;
  readonly request: {
    readonly method: string;
    readonly hostname: string;
    readonly path: string;
    readonly query: Readonly<Record<string, string>>;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  };
  readonly authorization: string;
}

const suite = JSON.parse(
  readFileSync(new URL("./fixtures/aws-sigv4-test-suite.json", import.meta.url), "utf8"),
) as {
  readonly region: string;
  readonly service: string;
  readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly signingDate: string;
  readonly requests: readonly Vector[];
};

const sessionTokenOf = (vector: Vector): string | undefined =>
  vector.request.headers["x-amz-security-token"];

/** The headers the suite lists besides the ones the signer sets itself. */
const ownHeadersOf = (vector: Vector): Record<string, string> =>
  Object.fromEntries(
    Object.entries(vector.request.headers).filter(
      ([name]) => !["host", "x-amz-date", "x-amz-security-token"].includes(name),
    ),
  );

describe("#1618 AC1: AWS Signature Version 4 test suite", () => {
  it("has every vector of the published suite that the fixture carries", () => {
    expect(suite.requests.length).toBeGreaterThanOrEqual(24);
  });

  it.each(suite.requests.map((vector) => [vector.name, vector] as const))(
    "signs %s exactly as AWS does",
    (_name, vector) => {
      const headers = signAwsRequest(
        {
          method: vector.request.method,
          host: vector.request.hostname,
          path: vector.request.path,
          query: vector.request.query,
          headers: ownHeadersOf(vector),
          body: vector.request.body,
          service: suite.service,
          region: suite.region,
          now: new Date(suite.signingDate),
          contentSha256Header: false,
        },
        { ...suite.credentials, sessionToken: sessionTokenOf(vector) },
      );

      expect(headers.authorization).toBe(vector.authorization);
      expect(headers["x-amz-date"]).toBe("20150830T123600Z");
      expect(headers["x-amz-security-token"]).toBe(sessionTokenOf(vector));
    },
  );

  // the suite's normalize-path cases whose canonical path is `/`: their canonical request is
  // get-vanilla's, so their known answer is its signature
  it.each([
    ["get-relative", "/example/.."],
    ["get-relative-relative", "/example1/example2/../.."],
    ["get-slash", "//"],
    ["get-slash-dot-slash", "/./"],
  ])("signs %s (%s) as get-vanilla: a non-S3 path is normalized", (_name, path) => {
    const headers = signAwsRequest(
      {
        method: "GET",
        host: "example.amazonaws.com",
        path,
        service: suite.service,
        region: suite.region,
        now: new Date(suite.signingDate),
        contentSha256Header: false,
      },
      suite.credentials,
    );

    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });
});

const S3_KEYS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const S3_DATE = new Date("2013-05-24T00:00:00Z");
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("#1618 AC1: AWS S3 documentation examples (single-encoded path, payload hash header)", () => {
  const s3 = (extra: {
    method?: string;
    path: string;
    query?: QueryParameters;
    headers?: Record<string, string>;
    body?: string;
  }) =>
    signAwsRequest(
      {
        method: extra.method ?? "GET",
        host: "examplebucket.s3.amazonaws.com",
        service: "s3",
        region: "us-east-1",
        now: S3_DATE,
        ...extra,
      },
      S3_KEYS,
    );

  it("GET Object with a Range", () => {
    const headers = s3({ path: "/test.txt", headers: { range: "bytes=0-9" } });

    expect(headers["x-amz-content-sha256"]).toBe(EMPTY_SHA);
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("PUT Object with a body and storage class", () => {
    const headers = s3({
      method: "PUT",
      path: "/test$file.text",
      body: "Welcome to Amazon S3.",
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
    });

    expect(headers.authorization).toContain(
      "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
  });

  it("GET Bucket Lifecycle (a subresource with no value)", () => {
    const headers = s3({ path: "/", query: { lifecycle: "" } });

    expect(headers.authorization).toContain(
      "Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
  });

  it("GET Bucket (List Objects) with a prefix and max-keys", () => {
    const headers = s3({ path: "/", query: { "max-keys": "2", prefix: "J" } });

    expect(headers.authorization).toContain(
      "Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });
});

describe("#1618 AC1: presigned query SigV4", () => {
  it("is AWS's documented presigned S3 GET URL", () => {
    const url = presignAwsUrl(
      {
        method: "GET",
        host: "examplebucket.s3.amazonaws.com",
        path: "/test.txt",
        service: "s3",
        region: "us-east-1",
        now: S3_DATE,
        expiresInSeconds: 86400,
        unsignedPayload: true,
      },
      S3_KEYS,
    );

    expect(url.href).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("carries the session token among the signed query parameters", () => {
    const url = presignAwsUrl(
      {
        method: "GET",
        host: "db.example.com:5432",
        path: "/",
        query: { Action: "connect", DBUser: "iam_user" },
        service: "rds-db",
        region: "eu-west-1",
        now: S3_DATE,
        expiresInSeconds: 900,
      },
      { ...S3_KEYS, sessionToken: "token/with+chars" },
    );

    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("token/with+chars");
    expect(url.searchParams.get("Action")).toBe("connect");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("#1618 AC1: the date AWS signs", () => {
  it("is the compact UTC form with no milliseconds", () => {
    expect(amzDateOf(new Date("2015-08-30T12:36:00.789Z"))).toBe("20150830T123600Z");
  });
});
