import type { OpenAPIV3 } from "openapi-types";
import { ScaffoldUsageError } from "./errors.js";
import { namesOf } from "./names.js";
import {
  awsVariables,
  isAwsScheme,
  regionOf,
  signMethodOf,
  type AwsVariables,
} from "./openapi-aws.js";

/**
 * How one credential goes out: the `Authorization` header (bearer, basic), another header, a query parameter, a
 * bearer token the client fetches itself (`oauth2`, client credentials) or one an injected port gives it (`oidc`).
 */
export type AuthKind = "bearer" | "basic" | "header" | "query" | "oauth2" | "oidc" | "sigv4";

/** The variables of an OAuth 2 client-credentials scheme besides its secret. */
export interface OAuthVariables {
  /** The token endpoint, the document's by default: `PETS_TOKEN_URL`. */
  readonly urlVariable: string;
  readonly urlKey: string;
  readonly tokenUrl: string;
  /** The client id: `PETS_CLIENT_ID`. */
  readonly idVariable: string;
  readonly idKey: string;
}

/** One security scheme the client applies to the requests that name it, with the process variable its secret is read from. */
export interface AuthModel {
  readonly scheme: string;
  readonly kind: AuthKind;
  /** The header or query parameter of an `apiKey` scheme. */
  readonly parameter: string | undefined;
  /** The process variable of the secret: `BILLING_API_KEY`; empty for `oidc`, which has none (a port gives the token). */
  readonly variable: string;
  /** The key in `appEnv`: `billingApiKey`. */
  readonly key: string;
  readonly oauth?: OAuthVariables;
  /** The variables of an AWS Signature Version 4 scheme: its `variable` is the secret access key. */
  readonly aws?: AwsVariables;
}

/** A scheme name the generated code may carry: letters, digits, `-` and `_`, starting with a letter. Nothing else is escaped, it is refused. */
const SCHEME_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

/** The scheme names the document gave that are not plain names: `ScaffoldUsageError` naming the first. */
function assertPlain(names: readonly string[]): void {
  const bad = names.find((name) => !SCHEME_NAME.test(name));
  if (bad !== undefined)
    throw new ScaffoldUsageError(
      `the security scheme ${JSON.stringify(bad)} of the document is not a plain name (letters, digits, - and _, starting with a letter): it would be written into generated code, so it is refused`,
    );
}

/** Two schemes whose names differ in punctuation or case only would share a variable or a method of the client: refused. */
function assertDistinct(auth: readonly AuthModel[]): readonly AuthModel[] {
  const taken = new Map<string, string>();
  for (const { scheme, kind, variable } of auth)
    for (const name of [variable, kind === "sigv4" ? signMethodOf(scheme) : ""]) {
      const other = taken.get(name);
      if (name !== "" && other !== undefined)
        throw new ScaffoldUsageError(
          `the security schemes ${JSON.stringify(other)} and ${JSON.stringify(scheme)} of the document are one name in the generated client (${name}): rename one of them`,
        );
      taken.set(name, scheme);
    }
  return auth;
}

/** The kinds `--auth` names, besides `auto`. */
export const AUTH_CHOICES = [
  "none",
  "bearer",
  "basic",
  "api-key",
  "oauth2-client-credentials",
  "oidc-port",
  "aws-sigv4",
] as const;

type Supported = Pick<AuthModel, "kind" | "parameter"> & { readonly tokenUrl?: string };

/** An `http` scheme by its name: bearer and basic, no other. */
const httpOf = (name: string): Supported | undefined =>
  name === "bearer" || name === "basic" ? { kind: name, parameter: undefined } : undefined;

/** What the generated client can send: `http` bearer and basic, `apiKey` in a header or the query, OAuth 2 client credentials, OpenID Connect. */
function supportedOf(scheme: OpenAPIV3.SecuritySchemeObject): Supported | undefined {
  if (scheme.type === "http") return httpOf(scheme.scheme.toLowerCase());
  if (isAwsScheme(scheme)) return { kind: "sigv4", parameter: undefined };
  if (scheme.type === "apiKey" && (scheme.in === "header" || scheme.in === "query"))
    return { kind: scheme.in, parameter: scheme.name };
  if (scheme.type === "oauth2" && scheme.flows.clientCredentials !== undefined)
    return {
      kind: "oauth2",
      parameter: undefined,
      tokenUrl: scheme.flows.clientCredentials.tokenUrl,
    };
  if (scheme.type === "openIdConnect") return { kind: "oidc", parameter: undefined };
  return undefined;
}

export const camelOfVariable = (variable: string): string =>
  variable
    .toLowerCase()
    .split("_")
    .map((word, index) => (index === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join("");

/** What `--auth <kind>` makes of a scheme of the document (or of none). */
const FORCED: Readonly<Record<string, (found: Supported | undefined) => Supported | undefined>> = {
  none: () => undefined,
  bearer: () => ({ kind: "bearer", parameter: undefined }),
  basic: () => ({ kind: "basic", parameter: undefined }),
  "api-key": (found) =>
    found?.kind === "header" || found?.kind === "query"
      ? found
      : { kind: "header", parameter: "x-api-key" },
  "oauth2-client-credentials": (found) => {
    if (found?.kind === "oauth2") return found;
    throw new ScaffoldUsageError(
      "--auth oauth2-client-credentials needs an oauth2 scheme with a clientCredentials flow in the document: its tokenUrl is where the client gets its token",
    );
  },
  "oidc-port": () => ({ kind: "oidc", parameter: undefined }),
  "aws-sigv4": () => ({ kind: "sigv4", parameter: undefined }),
};

const KIND_OF: Readonly<Record<string, AuthKind[]>> = {
  bearer: ["bearer"],
  basic: ["basic"],
  "api-key": ["header", "query"],
  "oauth2-client-credentials": ["oauth2"],
  "oidc-port": ["oidc"],
  "aws-sigv4": ["sigv4"],
};

/** The variables a scheme's credentials are read from: one secret for the scheme (`<NAME>_API_KEY`), plus the client id and token URL of OAuth 2. */
function schemeModel(
  scheme: string,
  found: Supported,
  base: string,
  several: boolean,
  region: string,
): AuthModel {
  const prefix = several ? `${base}_${namesOf(scheme).snake.toUpperCase()}` : base;
  if (found.kind === "sigv4") {
    const variable = `${prefix}_AWS_SECRET_ACCESS_KEY`;
    return {
      scheme,
      kind: "sigv4",
      parameter: undefined,
      variable,
      key: camelOfVariable(variable),
      aws: awsVariables(prefix, region, camelOfVariable),
    };
  }
  if (found.kind === "oidc")
    return { scheme, kind: "oidc", parameter: undefined, variable: "", key: "" };
  if (found.kind === "oauth2") {
    const variable = `${prefix}_CLIENT_SECRET`;
    return {
      scheme,
      kind: "oauth2",
      parameter: undefined,
      variable,
      key: camelOfVariable(variable),
      oauth: {
        urlVariable: `${prefix}_TOKEN_URL`,
        urlKey: camelOfVariable(`${prefix}_TOKEN_URL`),
        tokenUrl: found.tokenUrl ?? "",
        idVariable: `${prefix}_CLIENT_ID`,
        idKey: camelOfVariable(`${prefix}_CLIENT_ID`),
      },
    };
  }
  const variable = `${prefix}_API_KEY`;
  return {
    scheme,
    kind: found.kind,
    parameter: found.parameter,
    variable,
    key: camelOfVariable(variable),
  };
}

/** The one scheme `--auth <kind>` makes: the document's of that kind when it has one, else a plain one; none for `none`. */
function forcedAuth(
  forced: string,
  supported: readonly (readonly [string, Supported])[],
  base: string,
  region: string,
): readonly AuthModel[] {
  const make = FORCED[forced];
  if (make === undefined) throw new ScaffoldUsageError(`--auth: no such kind ${forced}`);
  const own = supported.find(([, found]) => (KIND_OF[forced] ?? []).includes(found.kind));
  const chosen = make(own?.[1]);
  assertPlain(own === undefined ? [] : [own[0]]);
  return chosen === undefined
    ? []
    : [schemeModel(own?.[0] ?? "default", chosen, base, false, region)];
}

/**
 * The schemes the client applies: the document's first global `security` requirement (all its schemes that the client
 * can send), else its first supported scheme; the schemes an operation's own `security` names (`named`) are applied
 * to that operation's calls only. `--auth <kind>` (`forced`) replaces all of it with one scheme of that kind (the
 * document's, when it has one), `--auth none` with nothing. One secret per scheme — `<NAME>_API_KEY` for one,
 * `<NAME>_<SCHEME>_API_KEY` for several.
 */
export function authOf(
  document: OpenAPIV3.Document,
  name: string,
  named: readonly string[] = [],
  forced = "auto",
): readonly AuthModel[] {
  const base = namesOf(name).snake.toUpperCase();
  const defined = document.components?.securitySchemes ?? {};
  const supported = Object.entries(defined).flatMap(([scheme, object]) => {
    const found = supportedOf(object as OpenAPIV3.SecuritySchemeObject);
    return found === undefined ? [] : [[scheme, found] as const];
  });
  if (forced !== "auto") return forcedAuth(forced, supported, base, regionOf(document));
  const required = Object.keys(document.security?.find((r) => Object.keys(r).length > 0) ?? {});
  const chosen = supported.filter(([scheme]) => [...required, ...named].includes(scheme));
  const used = chosen.length > 0 ? chosen : supported.slice(0, 1);
  assertPlain([...used.map(([scheme]) => scheme), ...required, ...named]);
  return assertDistinct(
    used.map(([scheme, found]) =>
      schemeModel(scheme, found, base, used.length > 1, regionOf(document)),
    ),
  );
}

/** The credentials that are a secret of the process: every kind but a token from a port. */
export const secretsOf = (auth: readonly AuthModel[]): readonly AuthModel[] =>
  auth.filter((one) => one.kind !== "oidc");
