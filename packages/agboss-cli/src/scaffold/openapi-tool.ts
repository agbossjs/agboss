import { dtoFileStem } from "./openapi-dto.js";
import { classHeader, comment, entry, importLine, propertyKey, text } from "./openapi-format.js";
import { portOf, effectOf, type ApiNames, type OperationEffect } from "./openapi-effect.js";
import { ANSWERS, inputTypeOf, outputTypeOf, requestLines } from "./openapi-request.js";
import { listEntry } from "./openapi-class.js";
import type { OperationModel } from "./openapi-spec.js";
import { render } from "./plan.js";

/** The framework DTOs a file needs: `NoInputDto`, `PlainTextDto`. */
const standardDtos = (types: readonly string[]): string[] =>
  types.filter((t) => t === "NoInputDto" || t === "PlainTextDto");

const dtoImports = (names: readonly string[]): string =>
  names.length === 0
    ? ""
    : `\n${[...new Set(names)]
        .sort()
        .map((name) => importLine([name], `../dto/${dtoFileStem(name)}.dto.js`))
        .join("\n")}`;

/** The `timeout` every generated tool gets: one a person wrote over it is theirs, and `--sync` keeps it. */
export const TOOL_TIMEOUT = "seconds(30)";

/** What `agboss describe` prints for a bare call. */
const bareReason = (op: OperationModel): string =>
  `${op.method} ${op.path} may repeat after a takeover: key it, or add OutboundRecovery.permanentLookup`;

function effectEntries(op: OperationModel, effect: OperationEffect): string[] {
  switch (effect) {
    case "read":
      return [entry(2, "effect", '"read-only"')];
    case "bare":
      return [
        entry(2, "effect", '"at-least-once"'),
        entry(2, "reason", JSON.stringify(bareReason(op))),
      ];
    default:
      return [entry(2, "effect", '"idempotent"')];
  }
}

/** The core imports of a tool: its decorator, `Idempotency`, `OutboundRecovery`. */
const coreNames = (effect: OperationEffect): string[] =>
  effect === "keyed"
    ? ["Idempotency", "OutboundRecovery", "Tool"]
    : effect === "fenced"
      ? ["Idempotency", "Tool"]
      : ["Tool"];

const unitNames = (effect: OperationEffect): string[] =>
  effect === "keyed" ? ["days", "hours", "seconds"] : ["seconds"];

/** The upgrade of a bare call to an idempotent one, for its author to uncomment. */
function upgradeHint(op: OperationModel, api: ApiNames): string[] {
  return [
    '    // To make a repeat harmless, key the call and make this tool `effect: "idempotent"`:',
    "    // inject `Idempotency` and a read of the API (`" + `${api.port}ReadPort` + "`), then",
    "    //   const { result } = await this.idempotency.sendOnce({",
    `    //     name: ${JSON.stringify(op.names.kebab)}, target: ${JSON.stringify(api.module)}, timeout: seconds(30), ttl: days(7),`,
    "    //     request: { /* the call, as plain JSON */ },",
    '    //     send: (call) => this.port.request({ /* … */ headers: { /* the API\'s key header */ "…": call.idempotencyKey }, signal: call.signal }),',
    "    //     recovery: OutboundRecovery.permanentLookup(async (lookup) => {",
    "    //       // look the call up by what it did: Reconciliation.completed(found) or .notExecuted()",
    "    //     }),",
    "    //   });",
  ];
}

/** What a tool's `execute` is made of: the operation, its port's field and the answer's expression. */
interface Body {
  readonly op: OperationModel;
  readonly api: ApiNames;
  readonly field: string;
  readonly answer: string;
  readonly effect: OperationEffect;
}

const fieldsOf = (b: Body, pad: string): string => requestLines(b.op, pad).join("\n");

/** A read, or a call that may repeat (a bare write, with the hint to key it). */
const directBody = (b: Body): string =>
  [
    `    const data = await ${b.field}.request({`,
    `      method: "${b.op.method}",`,
    fieldsOf(b, "      "),
    "    });",
    ...(b.effect === "bare" ? upgradeHint(b.op, b.api) : []),
    `    return ${b.answer};`,
  ].join("\n");

/** `PUT` / `DELETE`: the write behind `Idempotency.fenced`. */
const fencedBody = (b: Body): string =>
  [
    `    const data = await this.idempotency.fenced(${JSON.stringify(b.op.names.kebab)}, () => {`,
    `      return ${b.field}.request({`,
    `        method: "${b.op.method}",`,
    fieldsOf(b, "        "),
    "      });",
    "    });",
    `    return ${b.answer};`,
  ].join("\n");

/** A keyed write: `Idempotency.sendOnce`, the key out in the header, a replay within a day. */
const keyedBody = (b: Body): string =>
  [
    "    const { result } = await this.idempotency.sendOnce({",
    `      name: ${JSON.stringify(b.op.names.kebab)},`,
    `      target: ${JSON.stringify(b.api.module)},`,
    `      operation: ${JSON.stringify(b.op.names.snake)},`,
    "      request: {",
    fieldsOf(b, "        "),
    "      },",
    "      timeout: seconds(30),",
    "      ttl: days(7),",
    "      send: async (call) => {",
    `        const data = await ${b.field}.request({`,
    `          method: "${b.op.method}",`,
    "          ...call.request,",
    `          headers: { ${propertyKey(b.op.idempotencyHeader ?? "")}: call.idempotencyKey },`,
    "          signal: call.signal,",
    "        });",
    `        return ${b.answer};`,
    "      },",
    "      recovery: OutboundRecovery.replayWithin(hours(24)),",
    "    });",
    "    return result;",
  ].join("\n");

const BODIES: Readonly<Record<OperationEffect, (body: Body) => string>> = {
  read: directBody,
  bare: directBody,
  fenced: fencedBody,
  keyed: keyedBody,
};

function bodyOf(
  op: OperationModel,
  api: ApiNames,
  effect: OperationEffect,
  port: string,
  answer: string,
): string {
  return BODIES[effect]({ op, api, effect, answer, field: `this.${portFieldOf(port)}` });
}

/** `PetsApiReadPort` → `petsApiReadPort`. */
const portFieldOf = (port: string): string => port.charAt(0).toLowerCase() + port.slice(1);

/** The constructor: prettier puts a parameter property per line once there are two. */
function constructorOf(params: readonly [string, string][]): string {
  const props = params.map(([name, type]) => `private readonly ${name}: ${type}`);
  return props.length === 1
    ? `  constructor(${props.join("")}) {}`
    : ["  constructor(", ...props.map((p) => `    ${p},`), "  ) {}"].join("\n");
}

export function toolSource(op: OperationModel, api: ApiNames): string {
  const effect = effectOf(op);
  const input = inputTypeOf(op);
  const output = outputTypeOf(op);
  const port = portOf(api, effect);
  const standard = standardDtos([input, output]);
  const own = [input, output].filter((t) => !standard.includes(t));
  const imports = [
    importLine(coreNames(effect), "@agboss/core"),
    ...(standard.length === 0 ? [] : [importLine(standard, "@agboss/core/dto")]),
    importLine(unitNames(effect), "@agboss/core/units"),
    importLine([port], `../services/${api.module}.service.js`),
  ].join("\n");
  const deps = effect === "read" || effect === "bare" ? [port] : ["Idempotency", port];
  const params: [string, string][] = [
    ...(deps[0] === "Idempotency" ? ([["idempotency", "Idempotency"]] as [string, string][]) : []),
    [portFieldOf(port), port],
  ];
  return render("openapi/tool.ts.tmpl", {
    imports: imports + dtoImports(own),
    summary: op.summary,
    method: op.method,
    path: comment(op.path),
    options: [
      entry(2, "name", JSON.stringify(`${op.names.kebab}-tool`)),
      entry(2, "description", text(op.summary)),
      ...effectEntries(op, effect),
      entry(2, "timeout", TOOL_TIMEOUT),
      entry(2, "input", input),
      entry(2, "output", output),
      listEntry("deps", deps),
    ].join("\n"),
    header: classHeader(`${op.names.pascal}Tool`),
    constructor: constructorOf(params),
    parameters: op.input === undefined ? "" : `input: ${input}`,
    output,
    body: bodyOf(op, api, effect, port, ANSWERS[op.output.kind](output)),
  });
}
