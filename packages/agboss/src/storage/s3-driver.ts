import { AwsAuth } from "../cloud/auth-descriptors.js";
import { awsSettingsOf } from "../cloud/auth-settings.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { env } from "../environments/env-readers.js";
import type { EnvRef, OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import { secret } from "../environments/secret.js";
import { S3FileRepository } from "../infrastructure/s3/s3-file.repository.js";
import type { Milliseconds } from "../units/index.js";
import { defineStorageDriver, StorageRole, type ObjectDriver } from "./storage-driver.js";

/** `S3Driver({ bucket })` options. */
export interface S3DriverOptions {
  readonly bucket: string | EnvRef<string>;
  /** Default: `AWS_REGION` of the process. */
  readonly region?: string | EnvRef<string>;
  /** An S3-compatible endpoint (`https://minio.internal:9000`); none: AWS. */
  readonly endpoint?: string | EnvRef<string>;
  /**
   * How requests are signed: `AwsAuth.iam()` (the role the workload runs as — IRSA, EKS Pod Identity, the ECS
   * task role, the EC2 instance profile — with temporary keys renewed before they end, no static key in the
   * environment) or `AwsAuth.credentials({ … })`. Default: the keys below.
   */
  readonly auth?: AwsAuth;
  /** Default: `AWS_ACCESS_KEY_ID` of the process. Not with `auth`. */
  readonly accessKeyId?: SecretRef;
  /** Default: `AWS_SECRET_ACCESS_KEY` of the process. Not with `auth`. */
  readonly secretAccessKey?: SecretRef;
  /** The session token of temporary keys given as `accessKeyId` and `secretAccessKey`; none by default. Not with `auth`. */
  readonly sessionToken?: SecretRef | OptionalSecretRef;
  /**
   * The key prefix every object is under; default `agboss-a2a-files/`. One a URL would change — a `#`, `?`, `%` or
   * `\\`, a `.` or `..` segment, a line break — is refused at start.
   */
  readonly prefix?: string | EnvRef<string>;
  /**
   * How long one request may go with nothing sent and nothing received before it is stopped, with
   * `StoreError.CallTimeout`; default one minute. It bounds a stall, not the transfer: a large file on a slow link goes
   * on for as long as it moves. What moves is what the connection takes: raise it behind a proxy that takes a whole file
   * before it passes it on.
   */
  readonly commandTimeout?: Milliseconds;
}

/** The auth the options name: `auth`, or the keys (what the process's variables give, where an option is left out). */
function authOf(options: S3DriverOptions): AwsAuth {
  const { auth, accessKeyId, secretAccessKey, sessionToken } = options;
  const keys = [accessKeyId, secretAccessKey, sessionToken].some((key) => key !== undefined);
  if (auth !== undefined && keys)
    throw new ConfigError.Option({
      message:
        "S3Driver takes auth, or accessKeyId, secretAccessKey and sessionToken — not both: AwsAuth.credentials({ … }) carries the keys",
    });
  return (
    auth ??
    AwsAuth.credentials({
      accessKeyId: accessKeyId ?? secret("AWS_ACCESS_KEY_ID"),
      secretAccessKey: secretAccessKey ?? secret("AWS_SECRET_ACCESS_KEY"),
      ...(sessionToken === undefined ? {} : { sessionToken }),
    })
  );
}

/** The files in an S3 bucket (or an S3-compatible store), signed with Signature Version 4. */
export function S3Driver(options: S3DriverOptions): ObjectDriver {
  const { bucket, region, endpoint, prefix, commandTimeout } = options;
  const auth = authOf(options);
  const aws = awsSettingsOf(auth);
  return defineStorageDriver({
    role: StorageRole.Objects,
    backend: "s3",
    describes: `s3 ${typeof bucket === "string" ? bucket : `(${bucket.variable})`}`,
    // what the options leave out is read from the process's own AWS variables, at start; a role needs no key
    settings: {
      kind: "s3",
      bucket,
      region: region ?? env("AWS_REGION"),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(prefix === undefined ? {} : { prefix }),
      ...(commandTimeout === undefined ? {} : { commandTimeout }),
      awsAuth: auth.kind,
      ...aws.parameters,
      ...aws.secrets,
      ...(auth.kind === "iam"
        ? {
            ...(auth.metadataTimeout === undefined
              ? {}
              : { metadataTimeout: auth.metadataTimeout }),
            ...(auth.exchangeTimeout === undefined
              ? {}
              : { exchangeTimeout: auth.exchangeTimeout }),
          }
        : {}),
    },
    providers: [S3FileRepository],
  });
}
