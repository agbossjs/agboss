import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import {
  emptyCheckpoint,
  type BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "../../langchain-adapter/checkpoints.js";
import { expect } from "vitest";
import { SealingCheckpointSaver, type SealKeys } from "../../app/sealed-checkpointer.js";

export const OLD_KEY = "contract-seal-key-old";
export const NEW_KEY = "contract-seal-key-new";
export const SEAL_KEYS: SealKeys = { key: NEW_KEY, previousKey: OLD_KEY };
export const CANARY = "alice-sealed-canary@example.com";
export const META: CheckpointMetadata = { source: "loop", step: 1, parents: {} };

export const SEALED_VALUES: Record<string, unknown> = {
  messages: [{ text: CANARY }],
  move: { to: CANARY },
  prepared: { args: { email: CANARY } },
  decisions: { "call-1": { overrideInput: CANARY } },
  approvals: [{ note: CANARY }],
  piiTokens: { tok: CANARY },
  piiValues: [CANARY],
  piiKey: CANARY,
  count: 3,
  empty: null,
};

export const at = (threadId: string, namespace = ""): RunnableConfig => ({
  configurable: { thread_id: threadId, checkpoint_ns: namespace },
});

export const versionsOf = (values: Readonly<Record<string, unknown>>): Record<string, number> =>
  Object.fromEntries(Object.keys(values).map((channel) => [channel, 1]));

export const checkpointOf = (id: string, values: Record<string, unknown>): Checkpoint => ({
  ...emptyCheckpoint(),
  id,
  channel_values: values,
  channel_versions: versionsOf(values),
});

export const metadataWithWrites = (writes: unknown): CheckpointMetadata =>
  Object.assign({}, META, { writes });

export const writesOf = (metadata: CheckpointMetadata | undefined): unknown =>
  metadata === undefined ? undefined : Reflect.get(metadata, "writes");

export const isSealedEnvelope = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "$agboss-sealed" in value &&
  value["$agboss-sealed"] === 1 &&
  "k" in value &&
  (value.k === 0 || value.k === 1) &&
  "d" in value &&
  typeof value.d === "string" &&
  value.d.length > 0;

export const sealing = (
  saver: BaseCheckpointSaver,
  keys: SealKeys = SEAL_KEYS,
): SealingCheckpointSaver => new SealingCheckpointSaver(saver, keys);

export const failureOf = async (call: Promise<unknown>): Promise<unknown> => {
  try {
    await call;
  } catch (error) {
    return error;
  }
  return undefined;
};

export const listOf = async (
  saver: BaseCheckpointSaver,
  config: RunnableConfig,
): Promise<CheckpointTuple[]> => {
  const found: CheckpointTuple[] = [];
  for await (const each of saver.list(config)) found.push(each);
  return found;
};

function expectSealedValue(label: string, channel: string, value: unknown): void {
  if (channel === "empty") expect(value, label).toBeNull();
  else expect(isSealedEnvelope(value), label).toBe(true);
}

export function expectSealedRawTuple(raw: CheckpointTuple | undefined): void {
  expect(raw).toBeDefined();
  if (raw === undefined) return;
  expect(JSON.stringify([raw.checkpoint, raw.metadata, raw.pendingWrites])).not.toContain(CANARY);
  for (const [channel, value] of Object.entries(raw.checkpoint.channel_values))
    expectSealedValue(`raw channel ${channel}`, channel, value);
  expect(isSealedEnvelope(writesOf(raw.metadata)), "raw metadata.writes").toBe(true);
  for (const [, channel, value] of raw.pendingWrites ?? [])
    expectSealedValue(`raw pending write ${channel}`, channel, value);
}
