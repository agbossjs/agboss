import { camelOfVariable, type AuthModel } from "./openapi-auth.js";
import { awsSignLine } from "./openapi-aws.js";
import { access } from "./openapi-format.js";

/**
 * How a generated client sends its credentials, and keeps them out of its errors (#1625): an API may answer a refused
 * request with the request, and `fetch` quotes a header value it does not take. A tool's error goes on to the log and
 * to the model, so each scheme's lines remember what they send, and the client writes none of it into an error.
 */

/** The method that fetches the token of a client-credentials scheme. */
export const tokenMethod = (auth: AuthModel): string =>
  `${camelOfVariable(auth.scheme.replace(/\W+/gu, "_"))}Token`;

const keep = (value: string): string => `    credentials.push(${value});`;

/** The token of an `Authorization: Bearer …` header the client did not write from a variable. */
const KEEP_TOKEN = keep('headers.authorization.slice("Bearer ".length)');

/** The lines of code that add one scheme's secret to the request and remember it. */
export function authLines(auth: AuthModel): readonly string[] {
  const secret = `this.config.${auth.key}.reveal()`;
  switch (auth.kind) {
    case "oauth2":
      return [
        `    headers.authorization = \`Bearer \${await this.${tokenMethod(auth)}(signal)}\`;`,
        KEEP_TOKEN,
      ];
    case "oidc":
      return [
        "    headers.authorization = `Bearer ${await this.tokens.getBearerToken(signal)}`;",
        KEEP_TOKEN,
      ];
    case "sigv4":
      return [awsSignLine(auth.scheme)];
    case "bearer":
      return [`    headers.authorization = \`Bearer \${${secret}}\`;`, keep(secret)];
    case "basic":
      return [
        `    headers.authorization = \`Basic \${btoa(${secret})}\`;`,
        keep(secret),
        keep(`btoa(${secret})`),
        // the password alone: what follows the user's name
        keep(`${secret}.replace(/^[^:]*:/u, "")`),
      ];
    case "header":
      return [
        `    ${access("headers", (auth.parameter ?? "").toLowerCase())} = ${secret};`,
        keep(secret),
      ];
    case "query":
      return [
        `    url.searchParams.set(${JSON.stringify(auth.parameter)}, ${secret});`,
        keep(secret),
      ];
  }
}

const HELPERS = `
/** \`text\` as JSON writers write it: most as it is, some with \`\\/\` for a slash or with ASCII alone. */
const inJson = (text: string): readonly string[] => {
  const json = JSON.stringify(text).slice(1, -1);
  const ascii = Array.from({ length: json.length }, (_, at) => json.charCodeAt(at))
    .map((unit) =>
      unit < 127 ? String.fromCharCode(unit) : \`\\\\u\${unit.toString(16).padStart(4, "0")}\`,
    )
    .join("");
  return [json, ascii].flatMap((one) => [one, one.replaceAll("/", "\\\\/")]);
};

/** \`text\` without the credentials of the call, as they are, in a URL, in JSON or in JSON within JSON: an API may answer with the request it refused. */
const withoutCredentials = (text: string, credentials: readonly string[]): string => {
  const forms = credentials
    .filter((one) => one !== "")
    .flatMap((one) => [
      one,
      ...inJson(one),
      ...inJson(one).flatMap(inJson),
      encodeURIComponent(one),
      new URLSearchParams([["", one]]).toString().slice(1),
    ])
    .sort((a, b) => b.length - a.length)
    .map((form) => form.replace(/[$()*+.?[\\\\\\]^{|}]/gu, "\\\\$&"));
  return forms.length === 0
    ? text
    : text.replace(new RegExp(forms.join("|"), "giu"), "[credential]");
};

/** An error of \`fetch\` without the credentials, its cause too: it quotes a header value it does not take. */
const errorWithout = (error: unknown, credentials: readonly string[]): unknown => {
  if (!(error instanceof Error)) return error;
  const said = withoutCredentials(error.message, credentials);
  const cause = errorWithout(error.cause, credentials);
  return said === error.message && cause === error.cause ? error : new TypeError(said, { cause });
};
`;

/** What the template writes of a client that sends credentials; nothing for one that sends none. */
export const credentialParts = (sendsAny: boolean): Readonly<Record<string, string>> =>
  sendsAny
    ? {
        credentialHelpers: HELPERS,
        credentials: "    const credentials: string[] = [];\n",
        caught:
          ".catch((error: unknown) => {\n      throw errorWithout(error, credentials);\n    })",
        refusal: "      const said = withoutCredentials(text, credentials);\n",
        said: "said",
      }
    : { credentialHelpers: "", credentials: "", caught: "", refusal: "", said: "text" };
