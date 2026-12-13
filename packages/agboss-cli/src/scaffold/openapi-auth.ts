import type { OpenAPIV3 } from "openapi-types";
import { namesOf } from "./names.js";

/** How one credential goes out: the `Authorization` header (bearer, basic), another header, or a query parameter. */
export type AuthKind = "bearer" | "basic" | "header" | "query";

/** One security scheme the client applies to every request, with the process variable its secret is read from. */
export interface AuthModel {
  readonly scheme: string;
  readonly kind: AuthKind;
  /** The header or query parameter of an `apiKey` scheme. */
  readonly parameter: string | undefined;
  /** The process variable: `BILLING_API_KEY`. */
  readonly variable: string;
  /** The key in `appEnv`: `billingApiKey`. */
  readonly key: string;
}

type Supported = Pick<AuthModel, "kind" | "parameter">;

/** What the generated client can send: `http` bearer and basic, `apiKey` in a header or the query. */
function supportedOf(scheme: OpenAPIV3.SecuritySchemeObject): Supported | undefined {
  if (scheme.type === "http") {
    const name = scheme.scheme.toLowerCase();
    return name === "bearer" || name === "basic" ? { kind: name, parameter: undefined } : undefined;
  }
  if (scheme.type === "apiKey" && (scheme.in === "header" || scheme.in === "query"))
    return { kind: scheme.in, parameter: scheme.name };
  return undefined;
}

const camelOfVariable = (variable: string): string =>
  variable
    .toLowerCase()
    .split("_")
    .map((word, index) => (index === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join("");

/**
 * The schemes the client applies: the document's first global `security` requirement (all its schemes
 * that the client can send), else its first supported scheme. One secret per scheme —
 * `<NAME>_API_KEY` for one, `<NAME>_<SCHEME>_API_KEY` for several. A per-operation `security` is not read.
 */
export function authOf(document: OpenAPIV3.Document, name: string): readonly AuthModel[] {
  const defined = document.components?.securitySchemes ?? {};
  const supported = Object.entries(defined).flatMap(([scheme, object]) => {
    const found = supportedOf(object as OpenAPIV3.SecuritySchemeObject);
    return found === undefined ? [] : [[scheme, found] as const];
  });
  const required = Object.keys(document.security?.find((r) => Object.keys(r).length > 0) ?? {});
  const chosen = supported.filter(([scheme]) => required.includes(scheme));
  const used = chosen.length > 0 ? chosen : supported.slice(0, 1);
  const base = namesOf(name).snake.toUpperCase();
  return used.map(([scheme, found]) => {
    const variable =
      used.length === 1
        ? `${base}_API_KEY`
        : `${base}_${namesOf(scheme).snake.toUpperCase()}_API_KEY`;
    return { scheme, ...found, variable, key: camelOfVariable(variable) };
  });
}
