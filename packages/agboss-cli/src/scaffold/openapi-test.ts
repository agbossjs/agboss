import { dtoFileStem, sampleOf } from "./openapi-dto.js";
import { access, importLine, literal, type Sample } from "./openapi-format.js";
import type { OperationModel } from "./openapi-spec.js";
import type { AuthModel } from "./openapi-auth.js";
import { effectOf, type ApiNames } from "./openapi-effect.js";
import { inputTypeOf } from "./openapi-request.js";
import { render } from "./plan.js";

const WIDTH = 100;

/** What the generated tests set the API's secrets to. */
const SECRET = "test-secret-value";

/** The credential headers the client sends for `auth`, as a test expects them (lower-case names). */
function authHeaders(auth: readonly AuthModel[]): [string, string][] {
  return auth.flatMap((a): [string, string][] => {
    if (a.kind === "bearer") return [["authorization", `Bearer ${SECRET}`]];
    if (a.kind === "basic")
      return [["authorization", `Basic ${Buffer.from(SECRET).toString("base64")}`]];
    return a.kind === "header" ? [[(a.parameter ?? "").toLowerCase(), SECRET]] : [];
  });
}

/** `vi.stubEnv` of each secret, before every test. */
const stubEnvs = (auth: readonly AuthModel[]): string =>
  auth.length === 0
    ? ""
    : [
        "beforeEach(() => {",
        ...auth.map(
          (a) => `  vi.stubEnv(${JSON.stringify(a.variable)}, ${JSON.stringify(SECRET)});`,
        ),
        "});",
        "",
      ].join("\n");

/** The vitest imports, the secrets' stubs and their removal, shared by the two kinds of generated test. */
function hooksOf(auth: readonly AuthModel[]): Record<"vitest" | "hooks" | "unstub", string> {
  const hooks = stubEnvs(auth);
  return {
    vitest:
      hooks === ""
        ? "afterEach, describe, expect, it, vi"
        : "afterEach, beforeEach, describe, expect, it, vi",
    hooks,
    unstub: auth.length === 0 ? "" : "  vi.unstubAllEnvs();\n",
  };
}

/** The expectation of the credential headers the client sent. */
const headerCheckOf = (auth: readonly AuthModel[]): string => {
  const headers = authHeaders(auth);
  return headers.length === 0
    ? ""
    : `    expect(calls[0]?.init.headers).toMatchObject(${headerObject(headers)});\n`;
};

const headerObject = (pairs: readonly [string, string][]): string =>
  `{ ${pairs.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")} }`;

/** A path or query sample as the URL carries it (they are plain values). */
const plainText = (value: Sample): string =>
  typeof value === "object" ? JSON.stringify(value) : String(value);

/** The URL the generated test expects for the sample input — built the way the client builds it. */
function expectedUrl(
  op: OperationModel,
  baseUrl: string,
  input: Readonly<Record<string, Sample>>,
  auth: readonly AuthModel[],
): string {
  const path = op.path.replace(/\{([^}]+)\}/g, (match, name: string) => {
    const value = input[name];
    return value === undefined ? match : encodeURIComponent(plainText(value));
  });
  const url = new URL(`${baseUrl}${path}`);
  for (const p of op.params.filter((q) => q.in === "query")) {
    const value = input[p.field.name];
    const items = value === undefined ? [] : [value].flat();
    for (const item of items) url.searchParams.append(p.field.name, plainText(item));
  }
  for (const a of auth) if (a.kind === "query") url.searchParams.set(a.parameter ?? "", SECRET);
  return url.toString();
}

/** What the stubbed API answers: a sample of the output DTO, an empty list, or text. */
const answerOf = (op: OperationModel): string => {
  if (op.output.kind === "text") return JSON.stringify("ok");
  return op.output.kind === "list" ? "[]" : literal(sampleOf(op.output.model), 4);
};

const typeImportOf = (op: OperationModel): string =>
  op.input === undefined
    ? importLine(["NoInputDto"], "@agboss/core/dto", true)
    : importLine([op.input.name], `../dto/${dtoFileStem(op.input.name)}.dto.js`, true);

/** What a hostname or an IP address of a spec's server URL may be: anything else is never written into source. */
const HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$|^\[[0-9a-f:.]+\]$/iu;

/** The host the generated test opens to the network: the server URL's, refused unless it is a plain hostname or IP. */
export function allowedHostOf(baseUrl: string): string {
  const host = new URL(baseUrl).hostname;
  if (!HOST_PATTERN.test(host)) {
    throw new Error(
      `the server URL's host is not a plain hostname or IP address: ${JSON.stringify(host)}`,
    );
  }
  return host;
}

/** The tool's test: the API stubbed, the sample input sent, the request checked. */
export function testSource(
  op: OperationModel,
  baseUrl: string,
  api: ApiNames,
  auth: readonly AuthModel[],
): string {
  const input = op.input === undefined ? {} : sampleOf(op.input);
  const url = JSON.stringify(expectedUrl(op, baseUrl, input, auth));
  const urlCheck = `    expect(calls[0]?.url).toBe(${url});`;
  const body = op.body;
  const effect = effectOf(op);
  return render("openapi/tool.test.ts.tmpl", {
    ...hooksOf(auth),
    imports: [
      typeImportOf(op),
      importLine([`${op.names.pascal}Tool`], `./${op.names.kebab}.tool.js`),
      importLine([api.className], `../services/${api.module}.service.js`),
    ].join("\n"),
    host: JSON.stringify(allowedHostOf(baseUrl)),
    service: api.className,
    snake: `${op.names.kebab}-tool`,
    method: op.method,
    answer: answerOf(op),
    inputType: inputTypeOf(op),
    input: literal(input, 4),
    pascal: op.names.pascal,
    urlCheck:
      urlCheck.length <= WIDTH
        ? urlCheck
        : `    expect(calls[0]?.url).toBe(\n      ${url},\n    );`,
    bodyCheck:
      body === undefined || body.optional
        ? ""
        : `    expect(calls[0]?.init.body).toBe(JSON.stringify(${access("input", body.name)}));\n`,
    headerCheck: headerCheckOf(auth),
    keyCheck:
      effect === "keyed"
        ? `    expect(calls[0]?.init.headers).toHaveProperty([${JSON.stringify(op.idempotencyHeader)}]);\n`
        : "",
  });
}

/** The client's test: the credentials, the headers, the signal and the errors it adds to every call. */
export function serviceTestSource(
  api: ApiNames,
  baseUrl: string,
  auth: readonly AuthModel[],
): string {
  const url = new URL(`${baseUrl}/status`);
  url.searchParams.set("limit", "2");
  for (const a of auth.filter((q) => q.kind === "query"))
    url.searchParams.set(a.parameter ?? "", SECRET);
  return render("openapi/service.test.ts.tmpl", {
    ...hooksOf(auth),
    import: importLine([api.className], `./${api.module}.service.js`),
    service: api.className,
    host: JSON.stringify(allowedHostOf(baseUrl)),
    url: JSON.stringify(url.toString()),
    headerCheck: headerCheckOf(auth),
  });
}
