/** #1625: `@agboss/core/cloud` publishes the one SigV4 implementation, not a copy of it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as entry from "../../src/cloud/index.js";
import * as credentials from "../../src/cloud/aws-credentials.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";
import * as processSource from "../../src/cloud/aws-process-source.js";
import * as sigv4 from "../../src/cloud/aws-sigv4.js";

describe("#1625: the cloud entry", () => {
  it("exports the signer and the credential sources", () => {
    expect(Object.keys(entry)).toEqual(
      expect.arrayContaining([
        "AwsCredentialSource",
        "amzDateOf",
        "awsCredentialSourceOf",
        "presignAwsUrl",
        "signAwsRequest",
      ]),
    );
  });

  it("is the module's own functions and class", () => {
    expect(entry.signAwsRequest).toBe(sigv4.signAwsRequest);
    expect(entry.presignAwsUrl).toBe(sigv4.presignAwsUrl);
    expect(entry.amzDateOf).toBe(sigv4.amzDateOf);
    expect(entry.awsCredentialSourceOf).toBe(processSource.awsCredentialSourceOf);
    expect(entry.AwsCredentialSource).toBe(credentials.AwsCredentialSource);
  });

  it("signs a request with keys the application gave, and never prints them", async () => {
    const source = new entry.AwsCredentialSource({
      auth: {
        kind: "credentials",
        keys: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/SECRET" },
      },
      region: "us-east-1",
      environment: {},
      fetch: () => Promise.reject(new Error("no network")),
    });
    const signed = entry.signAwsRequest(
      {
        method: "GET",
        host: "example.amazonaws.com",
        path: "/",
        service: "execute-api",
        region: "us-east-1",
        now: new Date("2015-08-30T12:36:00Z"),
      },
      await source.credentials(),
    );
    expect(signed.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20150830\/us-east-1\/execute-api\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/u,
    );
    expect(JSON.stringify(signed)).not.toContain("wJalrXUtnFEMI");
  });

  describe("awsCredentialSourceOf: the chain of AwsAuth.iam() for code that cannot read process.env", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("finds the process's own keys, with no network", async () => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDPROCESS");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "process-secret-value");
      vi.stubEnv("AWS_SESSION_TOKEN", "process-token");
      const fetchStub = vi.fn();
      vi.stubGlobal("fetch", fetchStub);

      const keys = await entry
        .awsCredentialSourceOf({ auth: { kind: "iam" }, region: "eu-west-1" })
        .credentials();

      expect(keys).toMatchObject({ accessKeyId: "AKIDPROCESS", sessionToken: "process-token" });
      expect(fetchStub).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("takes the keys it is given as they are, whatever the process holds", async () => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDPROCESS");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "process-secret-value");

      const keys = await entry
        .awsCredentialSourceOf({
          auth: {
            kind: "credentials",
            keys: { accessKeyId: "AKIDGIVEN", secretAccessKey: "given" },
          },
          region: "eu-west-1",
        })
        .credentials();

      expect(keys.accessKeyId).toBe("AKIDGIVEN");
    });

    it("tells when keys expire by the clock it is given", async () => {
      for (const name of [
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_WEB_IDENTITY_TOKEN_FILE",
        "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      ])
        vi.stubEnv(name, "");
      vi.stubEnv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "/role");
      const clock = new VirtualClock();
      let made = 0;
      vi.stubGlobal("fetch", () => {
        made += 1;
        return Promise.resolve(
          Response.json({
            AccessKeyId: `AKIDTASK${String(made)}`,
            SecretAccessKey: "task",
            Token: "token",
            Expiration: new Date(clock.now().getTime() + 3_600_000).toISOString(),
          }),
        );
      });
      const source = entry.awsCredentialSourceOf({
        auth: { kind: "iam" },
        region: "eu-west-1",
        clock,
      });

      const first = await source.credentials();
      const again = await source.credentials();
      await clock.advance(hours(1));
      const renewed = await source.credentials();

      expect([first, again, renewed].map((keys) => keys.accessKeyId)).toEqual([
        "AKIDTASK1",
        "AKIDTASK1",
        "AKIDTASK2",
      ]);
      vi.unstubAllGlobals();
    });

    it("asks the metadata service through the global fetch when the process has no keys", async () => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", "");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "");
      vi.stubEnv("AWS_CONTAINER_CREDENTIALS_FULL_URI", "");
      vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", "");
      vi.stubEnv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "");
      const fetchStub = vi.fn(() => Promise.reject(new Error("metadata unreachable")));
      vi.stubGlobal("fetch", fetchStub);

      await expect(
        entry.awsCredentialSourceOf({ auth: { kind: "iam" }, region: "eu-west-1" }).credentials(),
      ).rejects.toThrow();

      expect(fetchStub).toHaveBeenCalled();
      vi.unstubAllGlobals();
    });
  });
});
