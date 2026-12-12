import type { AuthModel } from "./openapi-auth.js";
import { access, call, comment, entry, importLine } from "./openapi-format.js";
import {
  PORT_OF,
  PORTS,
  type ApiNames,
  type OperationEffect,
  type PortSpec,
} from "./openapi-effect.js";
import { render } from "./plan.js";

const WIDTH = 100;

/** `key: [A, B],` — the list moves one name per line when the entry is too long. */
export function listEntry(key: string, items: readonly string[]): string {
  const one = `  ${key}: [${items.join(", ")}],`;
  return one.length <= WIDTH
    ? one
    : [`  ${key}: [`, ...items.map((item) => `    ${item},`), "  ],"].join("\n");
}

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

/** The line of code that adds one scheme's secret to the request. */
function authLine(auth: AuthModel): string {
  const secret = `this.config.${auth.key}.reveal()`;
  switch (auth.kind) {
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

/** The `@Injectable({ effect, deps?, injectAs })` line, one name per line when it does not fit. */
function decoratorOf(
  writes: boolean,
  auth: readonly AuthModel[],
  names: readonly string[],
): string {
  const options: (readonly [string, string])[] = [
    ["effect", writes ? '"writes-external"' : '"reads"'],
    ...(auth.length === 0 ? [] : [["deps", "[appEnv]"] as const]),
    ["injectAs", `[${names.join(", ")}]`],
  ];
  const oneLine = call(0, "@Injectable", [], options);
  if (!oneLine.includes("\n")) return oneLine;
  const lines = options.map(([key, value]) =>
    key === "injectAs" ? listEntry(key, names) : entry(2, key, value),
  );
  return ["@Injectable({", ...lines, "})"].join("\n");
}

const importsOf = (auth: readonly AuthModel[]): string =>
  [
    importLine(
      [
        "AllowAmbientEffects",
        ...(auth.length === 0 ? [] : ["type InferEnv"]),
        "Injectable",
        "Port",
      ],
      "@agboss/core",
    ),
    ...(auth.length === 0 ? [] : ['import { appEnv } from "../config/app.env.js";']),
  ].join("\n");

/** `export class X implements A, B {` — on three lines when it does not fit, as prettier writes it. */
function headerOf(className: string, names: readonly string[]): string {
  const one = `export class ${className} implements ${names.join(", ")} {`;
  return one.length <= WIDTH
    ? one
    : `export class ${className}\n  implements ${names.join(", ")}\n{`;
}

export function serviceSource(
  api: ApiNames,
  baseUrl: string,
  source: string,
  kinds: ReadonlySet<OperationEffect>,
  auth: readonly AuthModel[],
): string {
  const line = `  readonly baseUrl = ${JSON.stringify(baseUrl)};`;
  const ports = PORTS.filter((port) => [...kinds].some((kind) => PORT_OF[kind] === port.suffix));
  const names = ports.map((port) => `${api.port}${port.suffix}`);
  const writes = ports.some((port) => port.suffix !== "ReadPort");
  return render("openapi/service.ts.tmpl", {
    title: api.title,
    source: comment(source),
    imports: importsOf(auth),
    ports: ports.map((port) => `\n${portSource(api, port)}\n`).join(""),
    allowance: JSON.stringify(`Generated OpenAPI HTTP client for ${api.title}`),
    decorator: decoratorOf(writes, auth, names),
    header: headerOf(api.className, names),
    baseUrl: line.length <= WIDTH ? line : `  readonly baseUrl =\n    ${JSON.stringify(baseUrl)};`,
    constructor:
      auth.length === 0
        ? ""
        : "\n  constructor(private readonly config: InferEnv<typeof appEnv>) {}\n",
    authorize: auth.map((a) => `${authLine(a)}\n`).join(""),
  });
}
