import type { OpenAPIV3 } from "openapi-types";
import type { EnvKey } from "./openapi-env-keys.js";

/**
 * AWS Signature Version 4 in a generated client (#1625): the document's scheme (`x-amazon-apigateway-authtype:
 * awsSigv4`) or `--auth aws-sigv4`. The client signs with `signAwsRequest` of `@agboss/core/cloud` — the one SigV4 of
 * the framework, not a copy — with the keys the project's environment holds as secrets. A key goes into the
 * credential source, which refuses a bad one by name and never prints its value; nothing here logs a header.
 */

/** The service of an API Gateway call: what `<NAME>_AWS_SERVICE` defaults to. */
export const DEFAULT_SERVICE = "execute-api";

/** The region when the document's server names none: what `<NAME>_AWS_REGION` defaults to. */
export const DEFAULT_REGION = "us-east-1";

/** The variables a SigV4 scheme reads, and the keys they have in `appEnv`. */
export interface AwsVariables {
  readonly idVariable: string;
  readonly idKey: string;
  /** The session token of temporary keys: optional. */
  readonly tokenVariable: string;
  readonly tokenKey: string;
  readonly regionVariable: string;
  readonly regionKey: string;
  readonly regionDefault: string;
  readonly serviceVariable: string;
  readonly serviceKey: string;
}

/** Whether the document's scheme is API Gateway's SigV4 (an `apiKey` named `Authorization` that says so). */
export function isAwsScheme(scheme: OpenAPIV3.SecuritySchemeObject): boolean {
  if (scheme.type !== "apiKey" || !("x-amazon-apigateway-authtype" in scheme)) return false;
  const kind = scheme["x-amazon-apigateway-authtype"];
  return typeof kind === "string" && kind.toLowerCase() === "awssigv4";
}

const REGION_OF_HOST = /\.((?:[a-z]+-)+\d)\.amazonaws\.com(?:\.cn)?$/u;

/** The region the first server's host names (`….execute-api.eu-west-1.amazonaws.com`), else `us-east-1`. */
export function regionOf(document: OpenAPIV3.Document): string {
  const url = document.servers?.[0]?.url ?? "";
  try {
    return REGION_OF_HOST.exec(new URL(url).hostname)?.[1] ?? DEFAULT_REGION;
  } catch {
    return DEFAULT_REGION;
  }
}

/** The variables of a SigV4 scheme, named from `prefix` (`PETS`); `camel` makes a key of a variable. */
export function awsVariables(
  prefix: string,
  regionDefault: string,
  camel: (variable: string) => string,
): AwsVariables {
  const id = `${prefix}_AWS_ACCESS_KEY_ID`;
  const token = `${prefix}_AWS_SESSION_TOKEN`;
  const region = `${prefix}_AWS_REGION`;
  const service = `${prefix}_AWS_SERVICE`;
  return {
    idVariable: id,
    idKey: camel(id),
    tokenVariable: token,
    tokenKey: camel(token),
    regionVariable: region,
    regionKey: camel(region),
    regionDefault,
    serviceVariable: service,
    serviceKey: camel(service),
  };
}

/** The keys a SigV4 scheme adds to `appEnv`, besides its secret access key: the key id, an optional token, the region and the service. */
export const awsEnvKeys = (aws: AwsVariables): EnvKey[] => [
  { key: aws.idKey, source: `secret(${JSON.stringify(aws.idVariable)})`, import: "secret" },
  {
    key: aws.tokenKey,
    source: `secret.optional(${JSON.stringify(aws.tokenVariable)})`,
    import: "secret",
  },
  {
    key: aws.regionKey,
    source: `env(${JSON.stringify(aws.regionVariable)}, { default: ${JSON.stringify(aws.regionDefault)} })`,
    import: "env",
  },
  {
    key: aws.serviceKey,
    source: `env(${JSON.stringify(aws.serviceVariable)}, { default: ${JSON.stringify(DEFAULT_SERVICE)} })`,
    import: "env",
  },
];

/** The name of the method that signs for a scheme: `signSigv4`. */
export const signMethodOf = (scheme: string): string =>
  `sign${scheme
    .split(/[^A-Za-z0-9]+/u)
    .filter((word) => word !== "")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("")}`;

/** The line of `request` that signs the call, after every other credential is on it. */
export const awsSignLine = (scheme: string): string =>
  `    await this.${signMethodOf(scheme)}(headers, { method, url, body });`;

/** The member that signs: the keys are read once into a credential source, then each call is signed with them. */
export function awsMember(scheme: string, secretKey: string, aws: AwsVariables): string {
  const method = signMethodOf(scheme);
  return `
  private ${method}Source: AwsCredentialSource | undefined;

  /** Signs a call of \`${scheme}\` with AWS Signature Version 4: the keys are the project's secrets, checked and never printed. */
  private async ${method}(
    headers: Record<string, string>,
    call: { readonly method: string; readonly url: URL; readonly body: unknown },
  ): Promise<void> {
    this.${method}Source ??= new AwsCredentialSource({
      auth: {
        kind: "credentials",
        keys: {
          accessKeyId: this.config.${aws.idKey}.reveal(),
          secretAccessKey: this.config.${secretKey}.reveal(),
          sessionToken: this.config.${aws.tokenKey}?.reveal(),
        },
      },
      region: this.config.${aws.regionKey},
      environment: {},
      fetch,
    });
    const query: Record<string, string[]> = {};
    for (const [name, value] of call.url.searchParams) query[name] = [...(query[name] ?? []), value];
    const signed = signAwsRequest(
      {
        method: call.method,
        host: call.url.host,
        path: call.url.pathname,
        query,
        headers: call.body === undefined ? {} : { "content-type": "application/json" },
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
        service: this.config.${aws.serviceKey},
        region: this.config.${aws.regionKey},
        now: new Date(),
      },
      await this.${method}Source.credentials(),
    );
    Object.assign(headers, signed);
  }
`;
}

/** The import the signing needs. */
export const AWS_IMPORT =
  'import { AwsCredentialSource, signAwsRequest } from "@agboss/core/cloud";';
