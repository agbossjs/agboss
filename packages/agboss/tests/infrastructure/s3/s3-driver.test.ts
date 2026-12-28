/**
 * #1400: what `S3Driver` declares — the settings of each way to sign, whole, so that a key, a role or a bound left
 * out of them is a failure here — and the location the file store reads from them.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { resolveReferences } from "../../../src/environments/define-env.js";
import { env, secret } from "../../../src/environments/index.js";
import { locationOf } from "../../../src/infrastructure/s3/s3-file-location.js";
import { S3FileRepository } from "../../../src/infrastructure/s3/s3-file.repository.js";
import { S3Driver } from "../../../src/storage/s3-driver.js";
import type { ResolvedSettings } from "../../../src/storage/settings.js";
import { StorageRole } from "../../../src/storage/storage-driver.js";
import { seconds } from "../../../src/units/index.js";

const ROLE = {
  roleArn: "arn:aws:iam::123456789012:role/files",
  externalId: "partner",
  roleSessionName: "agboss-files",
};

/** What the store reads of `S3Driver(options)` when the application starts with the variables given. */
const locationFor = (options: Parameters<typeof S3Driver>[0], variables: NodeJS.ProcessEnv = {}) =>
  locationOf(
    resolveReferences({ ...S3Driver(options).settings }, variables, "test") as ResolvedSettings,
  );

describe("#1400: the settings S3Driver declares", () => {
  it("a bucket alone: the region and the keys of the process, and nothing else", () => {
    const driver = S3Driver({ bucket: "files" });

    expect(driver).toMatchObject({
      role: StorageRole.Objects,
      backend: "s3",
      describes: "s3 files",
      providers: [S3FileRepository],
    });
    expect(driver.settings).toEqual({
      kind: "s3",
      bucket: "files",
      region: env("AWS_REGION"),
      awsAuth: "credentials",
      accessKeyId: secret("AWS_ACCESS_KEY_ID"),
      secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
    });
    expect(Object.keys(driver.settings)).not.toContain("endpoint");
    expect(Object.keys(driver.settings)).not.toContain("prefix");
  });

  it("a bucket named by a variable is described by the variable", () => {
    expect(S3Driver({ bucket: env("FILES_BUCKET") }).describes).toBe("s3 (FILES_BUCKET)");
  });

  it("every option is kept: the endpoint, the prefix, the region and the keys given", () => {
    const { settings } = S3Driver({
      bucket: "files",
      region: "eu-west-1",
      endpoint: "https://minio.test",
      prefix: "own/",
      commandTimeout: seconds(20),
      accessKeyId: secret("F_ID"),
      secretAccessKey: secret("F_SECRET"),
      sessionToken: secret("F_TOKEN"),
    });

    expect(settings).toEqual({
      kind: "s3",
      bucket: "files",
      region: "eu-west-1",
      endpoint: "https://minio.test",
      prefix: "own/",
      commandTimeout: seconds(20),
      awsAuth: "credentials",
      accessKeyId: secret("F_ID"),
      secretAccessKey: secret("F_SECRET"),
      sessionToken: secret("F_TOKEN"),
    });
  });

  it("does not copy IAM timeout fields from a credentials auth object into settings", () => {
    const options = {
      accessKeyId: secret("F_ID"),
      secretAccessKey: secret("F_SECRET"),
      metadataTimeout: seconds(2),
      exchangeTimeout: seconds(7),
    };
    const { settings } = S3Driver({ bucket: "files", auth: AwsAuth.credentials(options) });

    expect(settings).not.toHaveProperty("metadataTimeout");
    expect(settings).not.toHaveProperty("exchangeTimeout");
  });
});

describe("#1400: the location the store reads", () => {
  it("the process's keys sign, with no session token; the prefix is the default one", () => {
    const variables = {
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "I",
      AWS_SECRET_ACCESS_KEY: "S",
    };

    const { secrets, ...location } = locationFor({ bucket: "files" }, variables);
    expect(location).toEqual({
      bucket: "files",
      region: "us-east-1",
      endpoint: undefined,
      prefix: "agboss-a2a-files/",
      auth: {
        kind: "credentials",
        keys: { accessKeyId: "I", secretAccessKey: "S", sessionToken: undefined },
      },
    });
    // the secrets the keys were read from, told when the service refuses them (#1619)
    expect(secrets?.map((secret) => secret.reveal())).toEqual(["I", "S"]);
  });

  it("the driver's commandTimeout is the bound of its requests", () => {
    const auth = AwsAuth.iam();
    const options = { bucket: "files", region: "eu-west-1", auth };

    expect(locationFor({ ...options, commandTimeout: seconds(20) }).commandTimeout).toBe(
      seconds(20),
    );
    expect(locationFor(options)).not.toHaveProperty("commandTimeout");
  });

  it("a role with its external id, session name and both timeouts reaches the signer whole", () => {
    const auth = AwsAuth.iam({
      ...ROLE,
      metadataTimeout: seconds(2),
      exchangeTimeout: seconds(7),
    });

    expect(locationFor({ bucket: "files", region: "eu-west-1", auth }).auth).toEqual({
      kind: "iam",
      ...ROLE,
      metadataTimeout: seconds(2),
      exchangeTimeout: seconds(7),
    });
  });

  it("a role with nothing set asks for nothing: no timeout of its own, no key", () => {
    const options = { bucket: "files", region: "eu-west-1", auth: AwsAuth.iam() };

    expect(Object.keys(S3Driver(options).settings).sort()).toEqual([
      "awsAuth",
      "bucket",
      "kind",
      "region",
    ]);
    expect(locationFor(options).auth).toEqual({ kind: "iam" });
  });

  it("settings that are missing, of another driver, or lack a value are refused by name", () => {
    const settings = (more: object): ResolvedSettings => ({ kind: "s3", ...more });

    expect(() => locationOf(undefined)).toThrow(ConfigError.Option);
    expect(() => locationOf(undefined)).toThrow(/needs the application's @ObjectStorage/);
    expect(() => locationOf({ kind: "local-disk" })).toThrow(
      /object storage's local-disk driver, not S3Driver/,
    );
    expect(() => locationOf(settings({ region: "r" }))).toThrow(/S3Driver needs bucket/);
    expect(() => locationOf(settings({ bucket: "b", region: "" }))).toThrow(
      /S3Driver needs region/,
    );
    expect(() => locationOf(settings({ bucket: "b", region: "r" }))).toThrow(
      /S3Driver needs accessKeyId/,
    );
    expect(() => locationOf(settings({ bucket: "b", region: "r", accessKeyId: "i" }))).toThrow(
      /S3Driver needs secretAccessKey/,
    );
  });
});
