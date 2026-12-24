import { processEnvWith } from "../../../src/environments/overrides.js";
import {
  SecretRotationManager,
  type SecretSourceProvider,
} from "../../../src/environments/secret-runtime.js";
import type { Secret } from "../../../src/environments/secret.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds } from "../../../src/units/index.js";

/** A secret store a test controls: what it holds now, how often it was asked, whether it answers. */
export class TestStore {
  asked = 0;
  isDown = false;
  /** Set: the next answers wait for it. */
  gate: Promise<void> | undefined;

  constructor(public value: string) {}

  readonly provider: SecretSourceProvider = {
    kind: "fake",
    describes: "fake store",
    resolve: async () => {
      this.asked += 1;
      // what the store holds as it is asked, however late it answers
      const { value } = this;
      await this.gate;
      if (this.isDown) throw new Error("down");
      return { value };
    },
  };
}

/** What `rotating` gives: the clock and the manager behind the secrets, in the stores' order, and their environment. */
export interface Rotating {
  readonly clock: VirtualClock;
  readonly manager: SecretRotationManager;
  readonly secrets: readonly Secret[];
  readonly env: NodeJS.ProcessEnv;
}

/** Live secrets over `stores`, by the reference each stands in for, and the environment that carries them. */
export async function rotating(
  stores: readonly (readonly [unknown, TestStore])[],
): Promise<Rotating> {
  const clock = new VirtualClock();
  const manager = new SecretRotationManager({ clock, fetch, random: () => 1 });
  const bindings = stores.map(([, store], index) => ({
    key: `key${String(index)}`,
    provider: store.provider,
    secretId: `secret-${String(index)}`,
    refreshInterval: seconds(60),
  }));
  const held = await manager.start(bindings);
  const secrets = bindings.flatMap((binding) => held.get(binding) ?? []);
  const live = new Map<unknown, unknown>(
    stores.map(([reference], index) => [reference, secrets[index]]),
  );
  return { clock, manager, secrets, env: processEnvWith({}, [], live) };
}
