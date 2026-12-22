import { access, propertyKey } from "./openapi-format.js";
import type { OperationModel } from "./openapi-spec.js";

export const inputTypeOf = (op: OperationModel): string => op.input?.name ?? "NoInputDto";
export const outputTypeOf = (op: OperationModel): string =>
  op.output.kind === "text" ? "PlainTextDto" : op.output.model.name;

/** A path parameter in the URL: encoded, a number or a flag as its text. */
const encoded = (name: string, type: string): string => {
  const value = access("input", name);
  return `\${encodeURIComponent(${type === "number" || type === "boolean" ? `String(${value})` : value})}`;
};

/** `/pets/{id}` → a template literal with the input's path parameters filled in. */
export function pathExpression(op: OperationModel): string {
  const types = new Map(
    op.params.filter((p) => p.in === "path").map((p) => [p.field.name, p.field.type]),
  );
  if (types.size === 0) return JSON.stringify(op.path);
  const escaped = op.path.replace(/[`\\]|\$\{/g, (match) => `\\${match}`);
  const filled = escaped.replace(/\{([^}]+)\}/g, (match, name: string) => {
    const type = types.get(name);
    return type === undefined ? match : encoded(name, type);
  });
  return `\`${filled}\``;
}

/** The `path`, `query` and `body` lines of the request, at `pad`. */
export function requestLines(op: OperationModel, pad: string): string[] {
  const query = op.params.filter((p) => p.in === "query").map((p) => p.field.name);
  const lines = [`${pad}path: ${pathExpression(op)},`];
  if (query.length > 0)
    lines.push(
      `${pad}query: {`,
      ...query.map((n) => `${pad}  ${propertyKey(n)}: ${access("input", n)},`),
      `${pad}},`,
    );
  if (op.body !== undefined) lines.push(`${pad}body: ${access("input", op.body.name)},`);
  if (op.security !== undefined) lines.push(`${pad}auth: ${JSON.stringify(op.security)},`);
  return lines;
}

export const ANSWERS = {
  object: (type: string) => `data as ${type}`,
  list: (type: string) => `{ items: data } as ${type}`,
  text: () => `{ text: typeof data === "string" ? data : JSON.stringify(data) }`,
} as const;
