import { camelOfVariable, secretsOf, type AuthModel } from "./openapi-auth.js";
import { access, call, comment } from "./openapi-format.js";
import {
  PORT_OF,
  PORTS,
  type ApiNames,
  type OperationEffect,
  type PortSpec,
} from "./openapi-effect.js";
import { render } from "./plan.js";
import { constructorOf, decoratorOf, headerOf, importsOf } from "./openapi-class.js";
import { AWS_REFUSAL, awsMember, awsSignLine } from "./openapi-aws.js";

const WIDTH = 100;

function portSource(api: ApiNames, port: PortSpec): string {
  const options: (readonly [string, string])[] = [["effect", port.effect]];
  if (port.reason !== undefined) options.push(["reason", JSON.stringify(port.reason)]);
  return [
    `/** ${port.doc} */`,
    call(0, "@Port", [], options),
    `export abstract class ${api.port}${port.suffix} {`,
    "  abstract request(request: ApiRequest): Promise<unknown>;",
    "}",
  ].join("\n");
}

const tokenMethod = (auth: AuthModel): string =>
  `${camelOfVariable(auth.scheme.replace(/\W+/gu, "_"))}Token`;

/** The line of code that adds one scheme's secret to the request. */
function authLine(auth: AuthModel): string {
  const secret = `this.config.${auth.key}.reveal()`;
  switch (auth.kind) {
    case "oauth2":
      return `    headers.authorization = \`Bearer \${await this.${tokenMethod(auth)}(signal)}\`;`;
    case "oidc":
      return "    headers.authorization = `Bearer ${await this.tokens.getBearerToken(signal)}`;";
    case "sigv4":
      return awsSignLine(auth.scheme);
    case "bearer":
      return `    headers.authorization = \`Bearer \${${secret}}\`;`;
    case "basic":
      return `    headers.authorization = \`Basic \${btoa(${secret})}\`;`;
    case "header":
      return `    ${access("headers", (auth.parameter ?? "").toLowerCase())} = ${secret};`;
    case "query":
      return `    url.searchParams.set(${JSON.stringify(auth.parameter)}, ${secret});`;
  }
}

/** The port an OpenID Connect scheme's bearer token comes through: the project implements it. */
const tokenPortSource = (api: ApiNames): string =>
  [
    "/** Gives the client the bearer token of the API: the project's own (OpenID Connect, a vault, a cache). */",
    '@Port({ effect: "reads" })',
    `export abstract class ${api.port}TokenPort {`,
    "  abstract getBearerToken(signal?: AbortSignal): Promise<string>;",
    "}",
  ].join("\n");

/** The token a client-credentials scheme asks for, kept until shortly before it expires. */
function oauthMember(auth: AuthModel): string {
  const oauth = auth.oauth;
  if (oauth === undefined) return "";
  const method = tokenMethod(auth);
  return `
  private ${method}Cache: { readonly value: string; readonly expiresAt: number } | undefined;

  /** The OAuth 2 client-credentials token of \`${auth.scheme}\`: fetched once, kept until 30 seconds before it expires. */
  private async ${method}(signal?: AbortSignal): Promise<string> {
    const cached = this.${method}Cache;
    if (cached !== undefined && cached.expiresAt > Date.now() + 30_000) return cached.value;
    const response = await fetch(this.config.${oauth.urlKey}, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.${oauth.idKey},
        client_secret: this.config.${auth.key}.reveal(),
      }),
      ...(signal === undefined ? {} : { signal }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(\`token request answered \${String(response.status)}: \${text.slice(0, 200)}\`);
    }
    const token = JSON.parse(text) as { access_token: string; expires_in?: number };
    this.${method}Cache = {
      value: token.access_token,
      expiresAt: Date.now() + (token.expires_in ?? 300) * 1000,
    };
    return token.access_token;
  }
`;
}

const awsOf = (auth: AuthModel): string =>
  auth.aws === undefined ? "" : awsMember(auth.scheme, auth, auth.aws);

/** The member that says where the API lives: the environment's, or (a project without `app.env.ts`) the document's server. */
function baseUrlMember(settings: ApiSettings): string {
  if (settings.baseUrlKey !== undefined)
    return `  private get baseUrl(): string {\n    return this.config.${settings.baseUrlKey};\n  }`;
  const line = `  readonly baseUrl = ${JSON.stringify(settings.baseUrl)};`;
  return line.length <= WIDTH
    ? line
    : `  readonly baseUrl =\n    ${JSON.stringify(settings.baseUrl)};`;
}

/** What the client reads from the project's environment and from the document, besides its credentials. */
export interface ApiSettings {
  /** The document's server URL: the default of `<NAME>_BASE_URL`. */
  readonly baseUrl: string;
  /** The key in `appEnv`: `petsBaseUrl`. */
  /** The key in `appEnv` the base URL is read from; undefined when the project has no `app.env.ts`: the URL is then written in the client. */
  readonly baseUrlKey: string | undefined;
  /** The longest a call may take, in milliseconds (`--timeout`). */
  readonly timeoutMs: number;
  /** Some operation names its own `security`: a request says which schemes apply. */
  readonly perOperation: boolean;
  /** The `// @agboss-openapi {…}` line `--sync` reads (see `openapi-sync/provenance.ts`). */
  readonly provenance: string;
}

/** One scheme's line, run only when the request's `auth` list (when it has one) names the scheme. */
function guarded(auth: AuthModel, perOperation: boolean): string {
  const line = authLine(auth);
  return perOperation
    ? `    if (schemes === undefined || schemes.includes(${JSON.stringify(auth.scheme)})) {\n  ${line}\n    }\n`
    : `${line}\n`;
}

/** One constructor parameter of the client: its name, its type and the token of `deps`. */
interface Injected {
  readonly name: "config" | "tokens" | "clock";
  readonly type: string;
  readonly token: string;
}

/** What the client is constructed with: the environment, the token port of OpenID Connect, the clock a signature is dated by. */
function injectedOf(
  settings: ApiSettings,
  auth: readonly AuthModel[],
  tokenPort: string,
): readonly Injected[] {
  const all: readonly (Injected & { readonly needed: boolean })[] = [
    {
      name: "config",
      type: "InferEnv<typeof appEnv>",
      token: "appEnv",
      needed: settings.baseUrlKey !== undefined || secretsOf(auth).length > 0,
    },
    {
      name: "tokens",
      type: tokenPort,
      token: tokenPort,
      needed: auth.some((one) => one.kind === "oidc"),
    },
    {
      name: "clock",
      type: "Clock",
      token: "Clock",
      needed: auth.some((one) => one.kind === "sigv4"),
    },
  ];
  return all.filter((one) => one.needed);
}

export function serviceSource(
  api: ApiNames,
  settings: ApiSettings,
  source: string,
  kinds: ReadonlySet<OperationEffect>,
  auth: readonly AuthModel[],
): string {
  const ports = PORTS.filter((port) => [...kinds].some((kind) => PORT_OF[kind] === port.suffix));
  const names = ports.map((port) => `${api.port}${port.suffix}`);
  const writes = ports.some((port) => port.suffix !== "ReadPort");
  const tokenPort = `${api.port}TokenPort`;
  const injected = injectedOf(settings, auth, tokenPort);
  const has = (name: string): boolean => injected.some((one) => one.name === name);
  return render("openapi/service.ts.tmpl", {
    provenance: settings.provenance,
    title: api.title,
    source: comment(source),
    imports: importsOf(has("config"), has("clock")),
    ports: [
      ...ports.map((port) => `\n${portSource(api, port)}\n`),
      ...(has("tokens") ? [`\n${tokenPortSource(api)}\n`] : []),
    ].join(""),
    allowance: JSON.stringify(`Generated OpenAPI HTTP client for ${api.title}`),
    decorator: decoratorOf(
      writes,
      names,
      injected.map((one) => one.token),
    ),
    header: headerOf(api.className, names),
    baseUrl: baseUrlMember(settings),
    constructor: `${constructorOf(injected.map(({ name, type }) => [name, type]))}${auth.map(oauthMember).join("")}${auth.map(awsOf).join("")}`,
    schemesField: settings.perOperation
      ? "  /** The security schemes that apply to this call; none listed: the document's own. */\n  readonly auth?: readonly string[];\n"
      : "",
    schemes: settings.perOperation ? "    auth: schemes,\n" : "",
    // a signature is of one host and path: sent on to another, it would only give the session token away
    redirect: has("clock") ? '      redirect: "error",\n' : "",
    refusal: has("clock") ? AWS_REFUSAL : "",
    said: has("clock") ? "said" : "text",
    timeout: String(settings.timeoutMs),
    // the signature covers the request as it goes out: it is added after every other credential
    authorize: [...auth]
      .sort((a, b) => Number(a.kind === "sigv4") - Number(b.kind === "sigv4"))
      .map((a) => guarded(a, settings.perOperation))
      .join(""),
  });
}
