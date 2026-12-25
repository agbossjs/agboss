import { AWS_IMPORT } from "./openapi-aws.js";
import { call, entry, importLine } from "./openapi-format.js";

/** The lines around a generated client's members (#1625): its imports, its decorator, its header and its constructor. */

const WIDTH = 100;

/** `key: [A, B],` — the list moves one name per line when the entry is too long. */
export function listEntry(key: string, items: readonly string[]): string {
  const one = `  ${key}: [${items.join(", ")}],`;
  return one.length <= WIDTH
    ? one
    : [`  ${key}: [`, ...items.map((item) => `    ${item},`), "  ],"].join("\n");
}

/** The `@Injectable({ effect, deps?, injectAs })` line, one name per line when it does not fit. */
export function decoratorOf(
  writes: boolean,
  names: readonly string[],
  deps: readonly string[],
): string {
  const options: (readonly [string, string])[] = [
    ["effect", writes ? '"writes-external"' : '"reads"'],
    ...(deps.length === 0 ? [] : [["deps", `[${deps.join(", ")}]`] as const]),
    ["injectAs", `[${names.join(", ")}]`],
  ];
  const oneLine = call(0, "@Injectable", [], options);
  if (!oneLine.includes("\n")) return oneLine;
  const lines = options.map(([key, value]) =>
    key === "injectAs" ? listEntry(key, names) : entry(2, key, value),
  );
  return ["@Injectable({", ...lines, "})"].join("\n");
}

export const importsOf = (needsConfig: boolean, hasClock: boolean, hasAws = hasClock): string =>
  [
    importLine(
      [
        "AllowAmbientEffects",
        ...(hasClock ? ["Clock"] : []),
        ...(needsConfig ? ["type InferEnv"] : []),
        "Injectable",
        "Port",
      ],
      "@agboss/core",
    ),
    ...(needsConfig ? ['import { appEnv } from "../config/app.env.js";'] : []),
    ...(hasAws ? [AWS_IMPORT] : []),
  ].join("\n");

/** `export class X implements A, B {` — on three lines when it does not fit, as prettier writes it. */
export function headerOf(className: string, names: readonly string[]): string {
  const one = `export class ${className} implements ${names.join(", ")} {`;
  return one.length <= WIDTH
    ? one
    : `export class ${className}\n  implements ${names.join(", ")}\n{`;
}

/** The constructor: one parameter on a line, more one per line (as prettier writes it). */
export function constructorOf(params: readonly (readonly [string, string])[]): string {
  const props = params.map(([name, type]) => `private readonly ${name}: ${type}`);
  if (props.length === 0) return "";
  return props.length === 1
    ? `\n  constructor(${props.join("")}) {}\n`
    : `\n  constructor(\n${props.map((one) => `    ${one},`).join("\n")}\n  ) {}\n`;
}
