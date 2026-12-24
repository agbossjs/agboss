/**
 * #1400: `S3Driver` signs with `AwsAuth` (#1618): the role the workload runs as (`AwsAuth.iam()`) needs no static
 * key in the environment; temporary keys carry `x-amz-security-token`; keys the service refuses as expired are
 * renewed once; and no secret is in any error. Every request is checked by the in-process bucket (`FakeS3`).
 */
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { StoreErrorKind } from "../../../src/core/error-families/store-errors.js";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { resolveReferences } from "../../../src/environments/define-env.js";
import { secret } from "../../../src/environments/secret.js";
import { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import { isS3RequestError } from "../../../src/infrastructure/s3/s3-answers.js";
import type { ResolvedSettings } from "../../../src/storage/settings.js";
import { S3Driver } from "../../../src/storage/s3-driver.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { fileOf } from "../../../src/testing/contracts/file-contract-support.js";
import { FakeS3, S3_BUCKET, S3_ENDPOINT, S3_REGION } from "./fake-s3.js";

const POD = "http://169.254.170.23/v1/credentials";
const NOW = new Date("2026-01-05T09:00:00.000Z");

/** The settings `S3Driver(options)` resolves to, with the process's variables given. */
const settingsOf = (
  options: Omit<Parameters<typeof S3Driver>[0], "bucket">,
  processEnv: NodeJS.ProcessEnv = {},
): ResolvedSettings =>
  resolveReferences(
    { ...S3Driver({ bucket: S3_BUCKET, endpoint: S3_ENDPOINT, ...options }).settings },
    { AWS_REGION: S3_REGION, ...processEnv },
    "test",
  ) as ResolvedSettings;

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** A fetch that is the bucket and, at the Pod Identity address, an agent that gives the keys of each call in turn. */
function withAgent(bucket: FakeS3, keys: readonly { id: string; token: string }[]) {
  let given = 0;
  const asked: string[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = urlOf(input);
    if (!url.startsWith(POD)) return bucket.fetcher(input, init);
    asked.push(url);
    const key = keys[Math.min(given, keys.length - 1)];
    given += 1;
    return Promise.resolve(
      Response.json({
        AccessKeyId: key?.id,
        SecretAccessKey: "agent-secret",
        Token: key?.token,
        Expiration: new Date(NOW.getTime() + 3_600_000).toISOString(),
      }),
    );
  };
  return { fetcher, asked };
}

const acceptTemporary = (bucket: FakeS3, id: string, token: string): void => {
  bucket.keys.set(id, { secretAccessKey: "agent-secret", sessionToken: token });
};

describe("#1400: S3Driver's auth", () => {
  it("AwsAuth.iam() needs no AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY: its settings resolve with none", () => {
    const settings = settingsOf({ auth: AwsAuth.iam() });

    expect(settings.awsAuth).toBe("iam");
    expect("accessKeyId" in settings).toBe(false);
    expect("secretAccessKey" in settings).toBe(false);
  });

  it("without auth the keys are the process's, as before: unset, they fail the start naming the variable only", () => {
    expect(() => settingsOf({})).toThrow(/AWS_ACCESS_KEY_ID/);
    const settings = settingsOf(
      {},
      { AWS_ACCESS_KEY_ID: "AKIDTEST", AWS_SECRET_ACCESS_KEY: "secret-test" },
    );

    expect(settings.awsAuth).toBe("credentials");
  });

  it("keys given with an auth are refused, whichever it is: AwsAuth.credentials carries them", () => {
    const key = secret("K");
    for (const keys of [{ accessKeyId: key }, { secretAccessKey: key }, { sessionToken: key }]) {
      const declared = () => S3Driver({ bucket: "b", auth: AwsAuth.iam(), ...keys });
      expect(declared).toThrow(ConfigError.Option);
      expect(declared).toThrow(/auth, or accessKeyId/);
    }
  });

  it("temporary keys given as secrets sign with their session token: the bucket refuses them without it", async () => {
    const bucket = new FakeS3();
    acceptTemporary(bucket, "ASIATEMP", "session-token");
    const env = { T_ID: "ASIATEMP", T_SECRET: "agent-secret", T_TOKEN: "session-token" };
    const settings = settingsOf(
      {
        accessKeyId: secret("T_ID"),
        secretAccessKey: secret("T_SECRET"),
        sessionToken: secret("T_TOKEN"),
      },
      env,
    );
    const without = settingsOf(
      { accessKeyId: secret("T_ID"), secretAccessKey: secret("T_SECRET") },
      env,
    );

    await new S3FileRepository(new VirtualClock(NOW), settings, bucket.fetcher).save(fileOf());
    const refused = new S3FileRepository(new VirtualClock(NOW), without, bucket.fetcher).save(
      fileOf({ fileId: "task-9.0" }),
    );

    await expect(refused).rejects.toMatchObject({ operation: "PUT", status: 403 });
    expect(bucket.objects.size).toBe(2);
  });

  it("AwsAuth.iam() takes the keys of the process's own environment, session token included", async () => {
    const bucket = new FakeS3();
    acceptTemporary(bucket, "ASIAENV", "env-token");
    const store = new S3FileRepository(
      new VirtualClock(NOW),
      settingsOf({ auth: AwsAuth.iam() }),
      bucket.fetcher,
      {
        AWS_ACCESS_KEY_ID: "ASIAENV",
        AWS_SECRET_ACCESS_KEY: "agent-secret",
        AWS_SESSION_TOKEN: "env-token",
      },
    );

    await store.save(fileOf());

    expect(await store.findMetadata(fileOf())).toBeDefined();
    expect(bucket.callers.every((id) => id === "ASIAENV")).toBe(true);
  });

  it("AwsAuth.iam() on EKS Pod Identity: the agent's keys sign every request, fetched once while they last", async () => {
    const bucket = new FakeS3();
    acceptTemporary(bucket, "ASIAPOD", "pod-token");
    const { fetcher, asked } = withAgent(bucket, [{ id: "ASIAPOD", token: "pod-token" }]);
    const store = new S3FileRepository(
      new VirtualClock(NOW),
      settingsOf({ auth: AwsAuth.iam() }),
      fetcher,
      { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
    );

    await store.save(fileOf());
    await store.save(fileOf({ fileId: "task-1.1" }));
    await store.findBytes(fileOf());

    expect(asked).toHaveLength(1);
    expect(new Set(bucket.callers)).toEqual(new Set(["ASIAPOD"]));
  });

  it("keys the bucket refuses as expired are renewed and the request goes once more", async () => {
    const bucket = new FakeS3();
    acceptTemporary(bucket, "ASIAOLD", "old-token");
    acceptTemporary(bucket, "ASIANEW", "new-token");
    bucket.expired.add("ASIAOLD");
    const { fetcher, asked } = withAgent(bucket, [
      { id: "ASIAOLD", token: "old-token" },
      { id: "ASIANEW", token: "new-token" },
    ]);
    const store = new S3FileRepository(
      new VirtualClock(NOW),
      settingsOf({ auth: AwsAuth.iam() }),
      fetcher,
      { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
    );

    await store.save(fileOf());

    expect(asked).toHaveLength(2);
    expect(bucket.callers.slice(0, 2)).toEqual(["ASIAOLD", "ASIANEW"]);
    expect(await store.findMetadata(fileOf())).toBeDefined();
    expect(bucket.callers.slice(2).every((id) => id === "ASIANEW")).toBe(true);
  });

  it("keys that are refused again after the renewal fail with the status, never the keys: one retry, no more", async () => {
    const bucket = new FakeS3();
    acceptTemporary(bucket, "ASIAOLD", "old-token");
    acceptTemporary(bucket, "ASIANEW", "new-token");
    bucket.expired.add("ASIAOLD").add("ASIANEW");
    const { fetcher } = withAgent(bucket, [
      { id: "ASIAOLD", token: "old-token" },
      { id: "ASIANEW", token: "new-token" },
    ]);
    const store = new S3FileRepository(
      new VirtualClock(NOW),
      settingsOf({ auth: AwsAuth.iam() }),
      fetcher,
      { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
    );

    const failure: unknown = await store.save(fileOf()).catch((error: unknown) => error);

    expect(isS3RequestError(failure) && failure.status).toBe(400);
    const text = `${String(failure)} ${JSON.stringify(failure)}`;
    for (const secretText of ["agent-secret", "old-token", "new-token"])
      expect(text).not.toContain(secretText);
    expect(bucket.callers).toEqual(["ASIAOLD", "ASIANEW"]);
  });

  it("keys held in secrets are not renewed: an expired answer is the answer, once", async () => {
    const bucket = new FakeS3();
    bucket.expired.add("AKIDTEST");
    const store = new S3FileRepository(
      new VirtualClock(NOW),
      settingsOf({}, { AWS_ACCESS_KEY_ID: "AKIDTEST", AWS_SECRET_ACCESS_KEY: "secret-test" }),
      bucket.fetcher,
    );

    await expect(store.save(fileOf())).rejects.toMatchObject({ status: 400 });
    expect(bucket.callers).toEqual(["AKIDTEST"]);
  });

  it("a credential source that fails is StoreError.CredentialsUnavailable before any request is sent: the original is its cause, the answer's body is in no message", async () => {
    const bucket = new FakeS3();
    const fetcher: typeof fetch = (input, init) =>
      urlOf(input).startsWith(POD)
        ? Promise.resolve(new Response("SecretAccessKey=leak", { status: 500 }))
        : bucket.fetcher(input, init);
    const store = new S3FileRepository(
      new VirtualClock(NOW),
      settingsOf({ auth: AwsAuth.iam() }),
      fetcher,
      { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
    );

    const failure: unknown = await store.save(fileOf()).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      kind: StoreErrorKind.CredentialsUnavailable,
      code: "store.credentials-unavailable",
    });
    expect((failure as Error).cause).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ConfigError.ModelProvider);
    expect(`${String(failure)} ${String((failure as Error).cause)}`).not.toContain("leak");
    expect(bucket.requests).toEqual([]);
  });

  it("keys no header can carry are StoreError.CredentialsUnavailable too, no request sent, the key in no message", async () => {
    const bucket = new FakeS3();
    const env = { AWS_ACCESS_KEY_ID: "AKID\nleak", AWS_SECRET_ACCESS_KEY: "secret-test" };
    const store = new S3FileRepository(new VirtualClock(NOW), settingsOf({}, env), bucket.fetcher);

    const failure: unknown = await store.save(fileOf()).catch((error: unknown) => error);

    expect(failure).toMatchObject({ kind: StoreErrorKind.CredentialsUnavailable });
    expect(`${String(failure)} ${String((failure as Error).cause)}`).not.toContain("leak");
    expect(bucket.requests).toEqual([]);
  });
});
