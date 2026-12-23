import type {
  InvalidToolCall,
  MessageContent,
  ToolCall,
  UsageMetadata,
} from "../langchain-adapter/messages.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { DecisionOutcome } from "../llm/decision-response.js";
import type { RouteOutcome } from "../routers/index.js";
import type { UsageRecord } from "../finops/usage.js";
import { stableJson } from "../turns/index.js";
import { CassetteMissingError } from "./errors.js";
import type { RecordedRequestSummary } from "./vcr-summary.js";

/**
 * A cassette file (#395 PR 4): version 2 keeps, with every interaction, the component that made the
 * call and that component's `promptHash` / `schemaHash` at recording — what a replay and
 * `agboss gate check` compare with the application's to find a stale recording. A version 1
 * file (no hashes) is no longer read: it is re-recorded.
 */

/** A model's reply as a cassette keeps it: enough to rebuild the `AIMessage` it returned. */
export interface StoredReply {
  readonly content: MessageContent;
  readonly tool_calls?: ToolCall[];
  /** Calls whose arguments were no JSON (#395): replayed as the provider sent them. */
  readonly invalid_tool_calls?: InvalidToolCall[];
  readonly usage_metadata?: UsageMetadata;
  readonly response_metadata?: Record<string, unknown>;
}

const isObject = (value: unknown): boolean => typeof value === "object" && value !== null;

/** The component of an interaction and its hashes when it was recorded (version 2). */
const Recorded = {
  component: z.string().optional(),
  promptHash: z.string().optional(),
  schemaHash: z.string().optional(),
  /** What the request was, for a person (#1622): optional, so a cassette recorded before it replays as it did. */
  requestSummary: z.custom<RecordedRequestSummary>(isObject).optional(),
  /** The version of each feature a decision over a feature set asked (#1703), by id; staleness is per feature. */
  features: z.record(z.string(), z.string()).optional(),
};

const ChatInteraction = z.strictObject({
  kind: z.literal("chat"),
  key: z.string(),
  request: z.string(),
  ...Recorded,
  reply: z.custom<StoredReply>(isObject),
});

const DecisionInteraction = z.strictObject({
  kind: z.literal("decision"),
  key: z.string(),
  request: z.string(),
  ...Recorded,
  outcome: z.custom<RouteOutcome>(isObject),
});

const DecideInteraction = z.strictObject({
  kind: z.literal("decide"),
  key: z.string(),
  request: z.string(),
  ...Recorded,
  outcome: z.custom<DecisionOutcome>(isObject),
});

/** An embeddings batch as a cassette keeps it (#1519): its vectors as numbers and its spend's record. */
export interface StoredEmbedding {
  readonly vectors: readonly (readonly number[])[];
  readonly usage: UsageRecord;
  readonly modelVersion?: string;
}

const EmbedInteraction = z.strictObject({
  kind: z.literal("embed"),
  key: z.string(),
  request: z.string(),
  ...Recorded,
  outcome: z.custom<StoredEmbedding>(isObject),
});

const Interaction = z.discriminatedUnion("kind", [
  ChatInteraction,
  DecisionInteraction,
  DecideInteraction,
  EmbedInteraction,
]);

/** One recorded model call. */
export type Interaction = z.infer<typeof Interaction>;

/** The cassette format this version writes. */
export const CASSETTE_VERSION = 2;

const CassetteFile = z.strictObject({
  version: z.literal(CASSETTE_VERSION),
  interactions: z.array(Interaction),
});

/** A cassette as read: its format version and its interactions. */
export interface CassetteContent {
  readonly version: typeof CASSETTE_VERSION;
  readonly interactions: Interaction[];
}

/** How to record a cassette from scratch (a missing or unreadable one). */
export const RE_RECORD = "re-record it: run the test with vcr mode RECORD (and a model key)";

const isVersion1 = (raw: unknown): boolean =>
  typeof raw === "object" && raw !== null && "version" in raw && raw.version === 1;

/** The cassette in `file`; a missing or unreadable one fails here, before the test runs. */
export function readCassette(file: string): CassetteContent {
  if (!fs.existsSync(file)) {
    throw new CassetteMissingError({ message: `no cassette ${file} — ${RE_RECORD}` });
  }
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (isVersion1(raw)) {
    throw new CassetteMissingError({
      message: `${file} is a version 1 cassette (no prompt or schema hashes), which is no longer read — ${RE_RECORD}`,
    });
  }
  const parsed = CassetteFile.safeParse(raw);
  if (!parsed.success) {
    throw new CassetteMissingError({
      message: `${file} is not a cassette (${parsed.error.message}) — ${RE_RECORD}`,
    });
  }
  return parsed.data;
}

const compared = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * The interactions in the order a file keeps them (#1622): by key, kind and request — never by
 * the order calls arrived in, which parallel branches shuffle. Equal requests keep their order
 * (the sort is stable): the n-th recording of a request is still the n-th call's.
 */
export const canonicalOrderOf = (interactions: readonly Interaction[]): Interaction[] =>
  [...interactions].sort(
    (a, b) => compared(a.key, b.key) || compared(a.kind, b.kind) || compared(a.request, b.request),
  );

/** Writes the interactions as a version 2 cassette: keys sorted, interactions in canonical order (a stable diff). */
export function writeCassette(file: string, interactions: readonly Interaction[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = { version: CASSETTE_VERSION, interactions: canonicalOrderOf(interactions) };
  fs.writeFileSync(file, `${JSON.stringify(JSON.parse(stableJson(content)), null, 2)}\n`);
}
