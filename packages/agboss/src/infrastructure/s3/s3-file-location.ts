import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ResolvedSettings } from "../../storage/settings.js";
import { Secret } from "../../environments/secret.js";
import type { ResolvedAwsAuth } from "../../cloud/aws-credentials.js";
import type { Milliseconds } from "../../units/index.js";
import type { S3Location } from "./s3-client.js";
import { prefixProblemOf } from "./s3-file-layout.js";

/** What the store reads from the object storage's `S3Driver` settings. */
export function locationOf(
  settings: ResolvedSettings | undefined,
): S3Location & { readonly prefix: string } {
  if (settings === undefined)
    throw new ConfigError.Option({
      message:
        "S3FileRepository needs the application's @ObjectStorage({ driver: S3Driver({ bucket, … }) })",
    });
  return locationOfSettings(settings);
}

/** The location an `@ObjectStorage({ driver: S3Driver(…) })` resolved to. */
function locationOfSettings(settings: ResolvedSettings): S3Location & { readonly prefix: string } {
  if (settings.kind !== "s3")
    throw new ConfigError.Option({
      message: `S3FileRepository is on the object storage's ${settings.kind} driver, not S3Driver`,
    });
  const text = (name: string): string | undefined => {
    const value = settings[name];
    if (value instanceof Secret) return value.reveal();
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const secrets = ["accessKeyId", "secretAccessKey", "sessionToken"]
    .map((name) => settings[name])
    .filter((value) => value instanceof Secret);
  const required = (name: string): string => {
    const value = text(name);
    if (value === undefined) throw new ConfigError.Option({ message: `S3Driver needs ${name}` });
    return value;
  };
  const { commandTimeout } = settings;
  return {
    bucket: required("bucket"),
    region: required("region"),
    endpoint: text("endpoint"),
    auth: authOf(settings, text, required),
    secrets,
    ...(typeof commandTimeout === "number"
      ? { commandTimeout: commandTimeout as Milliseconds }
      : {}),
    prefix: checkedPrefix(text("prefix") ?? "agboss-a2a-files/"),
  };
}

/** How the driver signs (#1400): the role the workload runs as, or keys held in secrets (the default). */
function authOf(
  settings: ResolvedSettings,
  text: (name: string) => string | undefined,
  required: (name: string) => string,
): ResolvedAwsAuth {
  const milliseconds = (name: string): Milliseconds | undefined =>
    typeof settings[name] === "number" ? (settings[name] as Milliseconds) : undefined;
  if (settings.awsAuth === "iam")
    return {
      kind: "iam",
      roleArn: text("roleArn"),
      externalId: text("externalId"),
      roleSessionName: text("roleSessionName"),
      metadataTimeout: milliseconds("metadataTimeout"),
      exchangeTimeout: milliseconds("exchangeTimeout"),
    };
  const keysNow = () => ({
    accessKeyId: required("accessKeyId"),
    secretAccessKey: required("secretAccessKey"),
    sessionToken: text("sessionToken"),
  });
  // a key that is not there fails the start; read again for each request, for a cloud store may rotate them (#1619)
  keysNow();
  return {
    kind: "credentials",
    get keys() {
      return keysNow();
    },
  };
}

/** The prefix, if it leaves room for every key (#904) and a key under it is sent as it is (#1400). */
function checkedPrefix(prefix: string): string {
  const problem = prefixProblemOf(prefix);
  if (problem !== undefined)
    throw new ConfigError.Option({ message: `S3FileRepository: ${problem}` });
  return prefix;
}
