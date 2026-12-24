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
/** The backslashes before one sign, however many strings deep; bounded, so that an answer full of them costs no time. */
const ESCAPED = "\\\\\\\\{1,16}";

/** \`text\` as a pattern that finds it as it is and in JSON, where a writer may put any sign as a code (\`u002B\`) or behind a backslash. */
const written = (text: string): string =>
  (text.match(/\\\\+|[^\\\\]/gu) ?? [])
    .map((sign) => {
      const codes = sign
        .split("")
        .map((unit) => \`\${ESCAPED}u\${unit.charCodeAt(0).toString(16).padStart(4, "0")}\`)
        .join("");
      const bounds = [sign.length, 16 * sign.length].join();
      if (sign.startsWith("\\\\")) return \`(?:\\\\\\\\{\${bounds}}|\${codes})\`;
      const letter = /^\\\\([bfnrt])$/u.exec(JSON.stringify(sign).slice(1, -1))?.[1];
      const plain = sign.replace(/[$()*+.?[\\]^{|}/]/u, "\\\\$&");
      const forms = [\`(?:\${ESCAPED})?\${plain}\`, codes];
      if (letter !== undefined) forms.push(ESCAPED + letter);
      return \`(?:\${forms.join("|")})\`;
    })
    .join("");

/** \`text\` without the credentials of the call, as they are, in a URL or in JSON: an API may answer with the request it refused. */
const withoutCredentials = (text: string, credentials: readonly string[]): string => {
  const forms = credentials
    .filter((one) => one !== "")
    .flatMap((one) => [
      one,
      encodeURIComponent(one),
      new URLSearchParams([["", one]]).toString().slice(1),
    ])
    .sort((a, b) => b.length - a.length)
    .map(written);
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
