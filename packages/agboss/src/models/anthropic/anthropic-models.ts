import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ModelCapabilities, ReasoningSupport } from "../capabilities.js";
import type { ModelInputKind } from "../content.js";
import type { ProviderConnection } from "../handler.js";
import { CachedPart, CacheRetention } from "../prompt-caching.js";
import { ReasoningEffort } from "../reasoning.js";
import { isRecord } from "./anthropic-types.js";

/**
 * The models the API serves (`GET /v1/models`, paged by `after_id`) and what each says it supports —
 * its inputs, its thinking and its effort levels — as the startup check (`agboss gate check --models`)
 * reads them. A part the entry does not declare is not declared here either.
 */

const PAGE = 1000;
const MAX_PAGES = 50;

/** One model of the list, as far as this driver reads it. */
export type ModelEntry = Readonly<Record<string, unknown>> & { readonly id: string };

/** The effort levels the API names, as ours: its `max` is `xhigh`. */
const EFFORTS: readonly (readonly [string, ReasoningEffort])[] = [
  ["low", ReasoningEffort.Low],
  ["medium", ReasoningEffort.Medium],
  ["high", ReasoningEffort.High],
  ["xhigh", ReasoningEffort.ExtraHigh],
  ["max", ReasoningEffort.ExtraHigh],
];

const supports = (node: unknown): boolean => isRecord(node) && node.supported === true;

function inputsOf(capabilities: Readonly<Record<string, unknown>>): readonly ModelInputKind[] {
  return [
    "text",
    ...(supports(capabilities.image_input) ? (["image"] as const) : []),
    ...(supports(capabilities.pdf_input) ? (["file"] as const) : []),
  ];
}

function reasoningOf(
  capabilities: Readonly<Record<string, unknown>>,
): ReasoningSupport | undefined {
  const thinking = capabilities.thinking;
  if (!isRecord(thinking)) return undefined;
  const types = isRecord(thinking.types) ? thinking.types : {};
  const effort = isRecord(capabilities.effort) ? capabilities.effort : {};
  const efforts = EFFORTS.filter(([name]) => supports(effort[name])).map(([, level]) => level);
  return {
    supported: supports(thinking),
    efforts: [...new Set(efforts)],
    budget: supports(types.enabled),
    effortWithBudget: false,
    canTurnOff: true,
  };
}

/** What a model says it supports; every Claude model caches (5 minutes, an hour) and takes `temperature` and `max_tokens`. */
export function capabilitiesOf(entry: ModelEntry): ModelCapabilities {
  const declared = isRecord(entry.capabilities) ? entry.capabilities : undefined;
  const reasoning = declared === undefined ? undefined : reasoningOf(declared);
  return {
    model: entry.id,
    ...(declared === undefined ? {} : { inputs: inputsOf(declared) }),
    parameters: ["temperature", "max_tokens"],
    ...(reasoning === undefined ? {} : { reasoning }),
    promptCaching: {
      supported: true,
      retentions: [CacheRetention.FiveMinutes, CacheRetention.OneHour],
      cachedParts: Object.values(CachedPart),
    },
  };
}

const headersOf = (connection: ProviderConnection, version: string): Record<string, string> => ({
  ...connection.headers,
  ...(connection.apiKey === undefined ? {} : { "x-api-key": connection.apiKey }),
  "anthropic-version": version,
});

/** An entry of the list: an object that names its model (the id is taken as the text it reads as). */
const isEntry = (entry: unknown): entry is Readonly<Record<string, unknown>> & { id: unknown } =>
  isRecord(entry) && "id" in entry;

/** One page of the list: its entries and the id to ask after, when there is more. */
async function pageOf(
  connection: ProviderConnection,
  version: string,
  url: string,
): Promise<{ readonly entries: readonly ModelEntry[]; readonly next: string | undefined }> {
  const response = await connection.fetch(url, { headers: headersOf(connection, version) });
  if (!response.ok)
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: GET /v1/models answered ${String(response.status)}`,
    });
  const body: unknown = await response.json().catch(() => undefined);
  const data = isRecord(body) && Array.isArray(body.data) ? (body.data as unknown[]) : undefined;
  if (!isRecord(body) || data === undefined)
    throw new ConfigError.ModelProvider({
      message: `${connection.provider}: GET /v1/models answered no list of models`,
    });
  const entries = data.filter(isEntry).map((entry) => ({ ...entry, id: String(entry.id) }));
  const more = body.has_more === true && typeof body.last_id === "string";
  return { entries, next: more ? String(body.last_id) : undefined };
}

/** Every model of the list, page after page. */
async function listOf(
  connection: ProviderConnection,
  version: string,
): Promise<ReadonlyMap<string, ModelEntry>> {
  const models = new Map<string, ModelEntry>();
  const base = `${connection.baseUrl.replace(/\/$/, "")}/v1/models?limit=${String(PAGE)}`;
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { entries, next } = await pageOf(
      connection,
      version,
      after === undefined ? base : `${base}&after_id=${after}`,
    );
    for (const entry of entries) models.set(entry.id, entry);
    if (next === undefined) break;
    after = next;
  }
  return models;
}

/** The list fetched once per provider instance; a failed fetch is tried again by the next ask. */
export class ModelList {
  #list: Promise<ReadonlyMap<string, ModelEntry>> | undefined;

  constructor(private readonly version: string) {}

  async entryOf(model: string, connection: ProviderConnection): Promise<ModelEntry | undefined> {
    this.#list ??= listOf(connection, this.version);
    try {
      return (await this.#list).get(model);
    } catch (error) {
      this.#list = undefined;
      throw error;
    }
  }
}
