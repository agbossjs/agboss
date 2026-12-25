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

/** Reads a field from an error without letting a throwing getter break redaction. */
const safeRead = <T>(read: () => T): { readonly ok: true; readonly value: T } | { readonly ok: false } => {
  try {
    return { ok: true, value: read() };
  } catch {
    return { ok: false };
  }
};

/** Cleans the \`errors\` array of an \`AggregateError\`, failing closed when unreadable or past the budget. */
const cleanErrors = (
  error: AggregateError,
  credentials: readonly string[],
  seen: Set<Error>,
  budget: { left: number },
): { readonly errors: unknown[]; readonly changed: boolean } => {
  const rawList = safeRead((): unknown => error.errors);
  if (!rawList.ok || !Array.isArray(rawList.value))
    return { errors: [new TypeError("[unreadable errors]")], changed: true };
  const list = rawList.value as readonly unknown[];
  let changed = false;
  const errors: unknown[] = [];
  for (const index of list.keys()) {
    if (budget.left <= 0) {
      errors.push(new TypeError("[error truncated]"));
      changed = true;
      break;
    }
    const item = safeRead((): unknown => list[index]);
    const nextItem = item.ok
      ? cleanError(item.value, credentials, seen, budget)
      : new TypeError("[unreadable error]");
    if (!item.ok || nextItem !== item.value) changed = true;
    errors.push(nextItem);
  }
  return { errors, changed };
};

/** Reads and cleans an error's own message and cause chain without credentials. */
const cleanMessageAndCause = (
  error: Error,
  credentials: readonly string[],
  seen: Set<Error>,
  budget: { left: number },
): { readonly said: string; readonly nextCause: unknown; readonly changed: boolean } => {
  const msg = safeRead(() => error.message);
  const said = msg.ok ? withoutCredentials(msg.value, credentials) : "[unreadable error message]";
  const raw = safeRead((): unknown => error.cause);
  const nextCause = raw.ok
    ? cleanError(raw.value, credentials, seen, budget)
    : new TypeError("[unreadable cause]");
  return { said, nextCause, changed: !msg.ok || said !== msg.value || !raw.ok || nextCause !== raw.value };
};

/** Cleans an \`error\` (its \`cause\` and any \`AggregateError.errors\`) without credentials, failing closed at 64 errors. */
const cleanError = (
  error: unknown,
  credentials: readonly string[],
  seen: Set<Error>,
  budget: { left: number },
): unknown => {
  if (!(error instanceof Error)) return error;
  if (seen.has(error)) return undefined;
  if (budget.left <= 0) return new TypeError("[error truncated]");
  budget.left -= 1;
  seen.add(error);
  const base = cleanMessageAndCause(error, credentials, seen, budget);
  const agg =
    error instanceof AggregateError ? cleanErrors(error, credentials, seen, budget) : undefined;
  seen.delete(error);
  if (!base.changed && agg?.changed !== true) return error;
  const causeOpt = base.nextCause === undefined ? undefined : { cause: base.nextCause };
  return agg === undefined
    ? new TypeError(base.said, causeOpt)
    : new AggregateError(agg.errors, base.said, causeOpt);
};

/** An error of \`fetch\` without the credentials, its causes and gathered errors too. */
const errorWithout = (error: unknown, credentials: readonly string[]): unknown =>
  cleanError(error, credentials, new Set<Error>(), { left: 64 });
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
