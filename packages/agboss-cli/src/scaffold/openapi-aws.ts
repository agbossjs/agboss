import type { OpenAPIV3 } from "openapi-types";
import type { EnvKey } from "./openapi-env-keys.js";

/**
 * AWS Signature Version 4 in a generated client (#1625): the document's scheme (`x-amazon-apigateway-authtype:
 * awsSigv4`) or `--auth aws-sigv4`. The client signs with `signAwsRequest` of `@agboss/core/cloud` — the one SigV4 of
 * the framework, not a copy — with the credentials `awsCredentialSourceOf` finds: the static keys of the project's
 * environment when they are set, else the role the process runs as (`AwsAuth.iam()`: EKS, ECS, EC2, Lambda), with no
 * `process.env` in the project. A key goes into the credential source, which refuses a bad one by name and never
 * prints its value; nothing here logs a header.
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
  /** The role to assume when no static key is set: optional. */
  readonly roleVariable: string;
  readonly roleKey: string;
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
  const role = `${prefix}_AWS_ROLE_ARN`;
  const region = `${prefix}_AWS_REGION`;
  const service = `${prefix}_AWS_SERVICE`;
  return {
    idVariable: id,
    idKey: camel(id),
    tokenVariable: token,
    tokenKey: camel(token),
    roleVariable: role,
    roleKey: camel(role),
    regionVariable: region,
    regionKey: camel(region),
    regionDefault,
    serviceVariable: service,
    serviceKey: camel(service),
  };
}

const optionalSecret = (key: string, variable: string): EnvKey => ({
  key,
  source: `secret.optional(${JSON.stringify(variable)})`,
  import: "secret",
});

/**
 * The keys a SigV4 scheme adds to `appEnv`: the static keys and their token (each optional: none of them is the
 * process's own role), the role to assume, the region and the service.
 */
export const awsEnvKeys = (
  aws: AwsVariables,
  secretKey: { readonly key: string; readonly variable: string },
): EnvKey[] => [
  optionalSecret(aws.idKey, aws.idVariable),
  optionalSecret(secretKey.key, secretKey.variable),
  optionalSecret(aws.tokenKey, aws.tokenVariable),
  {
    key: aws.roleKey,
    source: `env.optional(${JSON.stringify(aws.roleVariable)})`,
    import: "env",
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

/**
 * The credential source of a scheme. A key id without its secret, or the other way round, is refused by name. The static
 * keys are read on every call, so rotated ones sign the next; the role's source is kept, for it renews what expires.
 */
const credentialsMember = (
  scheme: string,
  secretKey: { readonly key: string; readonly variable: string },
  aws: AwsVariables,
): string => {
  const method = signMethodOf(scheme);
  return `
  private ${method}Role: ReturnType<typeof awsCredentialSourceOf> | undefined;

  /** What \`${scheme}\` signs with: the static keys of the environment, else the role the process runs as. */
  private ${method}Credentials(): ReturnType<typeof awsCredentialSourceOf> {
    const accessKeyId = this.config.${aws.idKey}?.reveal();
    const secretAccessKey = this.config.${secretKey.key}?.reveal();
    const region = this.config.${aws.regionKey};
    const clock = this.clock;
    if (accessKeyId === undefined && secretAccessKey === undefined) {
      const roleArn = this.config.${aws.roleKey};
      this.${method}Role ??= awsCredentialSourceOf({ auth: { kind: "iam", roleArn }, region, clock });
      return this.${method}Role;
    }
    if (accessKeyId === undefined || secretAccessKey === undefined) {
      throw new Error(
        "${aws.idVariable} and ${secretKey.variable} are set one without the other",
      );
    }
    const sessionToken = this.config.${aws.tokenKey}?.reveal();
    const keys = { accessKeyId, secretAccessKey, sessionToken };
    return awsCredentialSourceOf({ auth: { kind: "credentials", keys }, region, clock });
  }
`;
};

/**
 * The members that sign: the credential source, then each call signed with what it gives. The query goes out as it is
 * signed: a space is `%20`, never the `+` a service may read as a plus.
 */
export function awsMember(
  scheme: string,
  secretKey: { readonly key: string; readonly variable: string },
  aws: AwsVariables,
): string {
  const method = signMethodOf(scheme);
  return `${credentialsMember(scheme, secretKey, aws)}
  /** Signs a call of \`${scheme}\` with AWS Signature Version 4; no key is ever printed. */
  private async ${method}(
    headers: Record<string, string>,
    call: { readonly method: string; readonly url: URL; readonly body: unknown },
  ): Promise<void> {
    call.url.search = call.url.search.replaceAll("+", "%20");
    // no prototype: a parameter may be called \`__proto__\`
    const query = Object.create(null) as Record<string, string[]>;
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
        now: this.clock.now(),
      },
      await this.${method}Credentials().credentials(),
    );
    Object.assign(headers, signed);
  }
`;
}

/** The import the signing needs. */
export const AWS_IMPORT =
  'import { awsCredentialSourceOf, signAwsRequest } from "@agboss/core/cloud";';

/** What a signed call reads of a refusal: AWS answers a bad signature with the request it expected, the session token in it. */
export const AWS_REFUSAL = `      // a refused signature is answered with the signed request, its session token too
      const token = headers["x-amz-security-token"];
      const said = token === undefined ? text : text.replaceAll(token, "[session token]");
`;
