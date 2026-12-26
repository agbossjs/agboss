/**
 * #1401: broken checkpoint savers that must fail `sealedCheckpointSaverContract`.
 */
import type {
  Checkpoint,
  CheckpointMetadata,
  CheckpointTuple,
  RunnableConfig,
} from "../../../src/langchain-adapter/index.js";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/in-memory-checkpoint-saver.js";
import { sealedCheckpointSaverContract } from "../../../src/testing/contracts/index.js";

/** Drops the `$agboss-sealed` marker from stored channel values (simulates a store mangling `$`-keys). */
class StrippingEnvelopeSaver extends InMemoryCheckpointSaver {
  override put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
  ): Promise<RunnableConfig> {
    const stripped: Record<string, unknown> = {};
    for (const [channel, value] of Object.entries(checkpoint.channel_values)) {
      if (typeof value === "object" && value !== null && "$agboss-sealed" in value)
        stripped[channel] = { d: Reflect.get(value, "d") };
      else stripped[channel] = value;
    }
    return super.put(config, { ...checkpoint, channel_values: stripped }, metadata);
  }
}

/** Leaks a plaintext copy of the canary inside `metadata` on read. */
class LeakingSaver extends InMemoryCheckpointSaver {
  override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const tuple = await super.getTuple(config);
    if (tuple === undefined) return undefined;
    return {
      ...tuple,
      metadata: Object.assign({}, tuple.metadata, {
        leaked: "alice-sealed-canary@example.com",
      }),
    };
  }
}

/** Collapses every `checkpoint_ns` to `""`, breaking namespace AAD isolation. */
class FlatNamespaceSaver extends InMemoryCheckpointSaver {
  constStrip(config: RunnableConfig): RunnableConfig {
    return { ...config, configurable: { ...config.configurable, checkpoint_ns: "" } };
  }

  override put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
  ): Promise<RunnableConfig> {
    return super.put(this.constStrip(config), checkpoint, metadata);
  }

  override getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    return super.getTuple(this.constStrip(config));
  }
}

let stripping = new StrippingEnvelopeSaver();
sealedCheckpointSaverContract({
  name: "stripping-envelope",
  reset: () => {
    stripping = new StrippingEnvelopeSaver();
  },
  instance: () => stripping,
});

let leaking = new LeakingSaver();
sealedCheckpointSaverContract({
  name: "leaking-plaintext",
  reset: () => {
    leaking = new LeakingSaver();
  },
  instance: () => leaking,
});

let flat = new FlatNamespaceSaver();
sealedCheckpointSaverContract({
  name: "flat-namespace",
  reset: () => {
    flat = new FlatNamespaceSaver();
  },
  instance: () => flat,
});
