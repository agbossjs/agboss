import { existsSync } from "node:fs";
import { join } from "node:path";
import type { OpenAPIV3 } from "openapi-types";
import { ScaffoldError, ScaffoldUsageError } from "./errors.js";
import { camelOf, namesOf } from "./names.js";
import { authOf, camelOfVariable, type AuthModel } from "./openapi-auth.js";
import { effectOf, type ApiNames, type OperationEffect } from "./openapi-effect.js";
import { provenanceFor, provenanceLine } from "../openapi-sync/provenance.js";
import type { ApiSettings } from "./openapi-service.js";
import { schemesOf } from "./openapi-security.js";
import { baseUrlOf, loadDocument, operationsOf, type OperationModel } from "./openapi-spec.js";

/** What `agboss generate openapi` reads: the document, the choice of operations and how the client is made (#193, #1625). */
export interface OpenApiOptions {
  readonly url?: string | undefined;
  readonly workflow?: string | undefined;
  readonly agent?: string | undefined;
  readonly application?: string | undefined;
  /** Comma-separated operationIds (or full tool names); every operation when missing. */
  readonly operations?: string | undefined;
  /** The header that keys a POST/PATCH (besides `Idempotency-Key` and `X-Idempotency-Key`). */
  readonly idempotencyHeader?: string | undefined;
  /** The longest a call of the client may take, in milliseconds (default 30000). */
  readonly timeout?: string | undefined;
  /** How the client authenticates: `auto` (from the document), `none`, `bearer`, … */
  readonly auth?: string | undefined;
  /** Bring the client already generated for the name up to date with its document. */
  readonly sync?: boolean | undefined;
}

/** The default of `--timeout`: a call of the generated client is aborted after this many milliseconds. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** `--timeout <ms>` as a positive whole number of milliseconds. */
function timeoutOf(text: string | undefined): number {
  if (text === undefined) return DEFAULT_TIMEOUT_MS;
  const ms = Number(text);
  if (!Number.isInteger(ms) || ms <= 0)
    throw new ScaffoldUsageError(`--timeout needs a positive number of milliseconds, got ${text}`);
  return ms;
}

/** `pets` → `PetsApiService` in `services/pets-api.service.ts` (a name already ending in "api" keeps it). */
export function apiNamesOf(name: string): ApiNames {
  const base = namesOf(name);
  const api = /(^|_)api$/.test(base.snake) ? base : namesOf(`${name} api`);
  const service = namesOf(`${api.kebab} service`);
  return {
    title: base.title,
    className: service.pascal,
    field: camelOf(service),
    module: api.kebab,
    port: api.pascal,
  };
}

/** The operations `--operations` names (by operationId or tool name), in its order. */
function selected(
  all: readonly OperationModel[],
  only: string | undefined,
): readonly OperationModel[] {
  if (only === undefined) return all;
  return only
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .map((name) => {
      const found = all.find(
        (op) => op.names.snake === namesOf(name).snake || `${op.names.kebab}-tool` === name,
      );
      if (found === undefined) {
        const known = all.map((op) => `${op.names.kebab}-tool`).join(", ");
        throw new ScaffoldUsageError(`No operation "${name}" in the document — one of: ${known}`);
      }
      return found;
    });
}

/** Everything `agboss generate openapi` makes its files from: the document read once, as the generator and `--sync` see it. */
export interface OpenApiModel {
  readonly api: ApiNames;
  readonly source: string;
  readonly document: OpenAPIV3.Document;
  readonly operations: readonly OperationModel[];
  readonly auth: readonly AuthModel[];
  readonly settings: ApiSettings;
  readonly kinds: ReadonlySet<OperationEffect>;
  /** The `<NAME>_BASE_URL` variable of the client and its default; undefined in a project without `app.env.ts`. */
  readonly baseUrl:
    { readonly variable: string; readonly key: string; readonly default: string } | undefined;
}

/**
 * When some operation says its own `security`, every operation names the schemes it uses: the document's by default. The
 * scheme `--auth <kind>` puts in the place of the document's (`forced`) is the one of every operation that is not public.
 */
function withSecurity(
  chosen: readonly OperationModel[],
  document: OpenAPIV3.Document,
  forced: readonly AuthModel[] | undefined,
): readonly OperationModel[] {
  if (chosen.every((op) => op.security === undefined)) return chosen;
  const shared = forced?.map((one) => one.scheme) ?? schemesOf(document.security);
  return chosen.map((op) => ({
    ...op,
    security:
      op.security === undefined || (forced && op.security.length > 0) ? shared : op.security,
  }));
}

/** The model of the document at `source` for the client `name`. */
export async function modelOf(
  root: string,
  name: string,
  source: string,
  options: OpenApiOptions,
  dir: string,
): Promise<OpenApiModel> {
  const withEnv = existsSync(join(root, dir, "config/app.env.ts"));
  const document = await loadDocument(root, source);
  const chosen = selected(operationsOf(document, options.idempotencyHeader), options.operations);
  const forced = options.auth ?? "auto";
  const auth = authOf(
    document,
    name,
    chosen.flatMap((op) => op.security ?? []),
    forced,
  );
  const operations = withSecurity(chosen, document, forced === "auto" ? undefined : auth);
  if (operations.length === 0) throw new ScaffoldError(`${source}: the document has no operations`);
  const baseUrl = baseUrlOf(document, source);
  const base = namesOf(name).snake.toUpperCase();
  const key = camelOfVariable(`${base}_BASE_URL`);
  return {
    api: apiNamesOf(name),
    source,
    document,
    operations,
    auth,
    settings: {
      baseUrl,
      baseUrlKey: withEnv ? key : undefined,
      timeoutMs: timeoutOf(options.timeout),
      perOperation: operations.some((op) => op.security !== undefined),
      provenance: provenanceLine(
        provenanceFor(source, document, operations, options.operations, options),
      ),
    },
    kinds: new Set(operations.map(effectOf)),
    baseUrl: withEnv ? { variable: `${base}_BASE_URL`, key, default: baseUrl } : undefined,
  };
}
