/**
 * #1401 in a running application: with `@DatabaseStorage({ piiSecret })` what reaches the checkpoint saver is
 * ciphertext — the run still finishes, reading its own checkpoints — and without one the checkpoint is as before.
 */
import { MemorySaver } from "../../src/langchain-adapter/index.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import { replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { KeyedAgent, KeyedApplication, KeyedStart, UnkeyedApplication } from "./keyed.fixture.js";
import { PII_KEY_VARIABLE } from "./pii.fixture.js";

const MESSAGE = { text: "EMP-0042 at ann@acme.io, +1 555 123 4567, from zoe-7" };
const EXECUTION = { execution: { userId: "zoe-7" } };

beforeAll(() => {
  vi.stubEnv("PII_APP_KEY", "shared-app-key");
  vi.stubEnv(PII_KEY_VARIABLE, "own-policy-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

/** Everything the store was given for the run, as text. */
const storedBy = (
  puts: { readonly mock: { readonly calls: readonly unknown[][] } },
  writes: { readonly mock: { readonly calls: readonly unknown[][] } },
): string =>
  [...puts.mock.calls, ...writes.mock.calls]
    .map((args) => JSON.stringify(args.slice(1, 3)))
    .join("\n");

describe("#1401: a checkpoint is sealed in a running application", () => {
  testWith(KeyedApplication, { storage: "listed" })(
    "with a piiSecret the saver is given ciphertext, and the run finishes on the checkpoints it sealed",
    async ({ app, mockModel }) => {
      const puts = vi.spyOn(SqliteCheckpointSaver.prototype, "put");
      const writes = vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites");
      mockModel(KeyedAgent).thenReturnAlways(replyWith("ok"));

      const result = await execute(app, KeyedStart, MESSAGE, EXECUTION);

      const stored = storedBy(puts, writes);
      expect(result.status).toBe("finished");
      expect(stored).toContain("$agboss-sealed");
      expect(stored).not.toContain("ann@acme.io");
      expect(stored).not.toContain("EMP-0042");
      puts.mockRestore();
      writes.mockRestore();
    },
  );

  testWith(KeyedApplication, { storage: "listed" })(
    "an application that declares piiSecret is sealed under testWith's fallback key when its variable is unset",
    async ({ app, mockModel }) => {
      vi.stubEnv("PII_APP_KEY", undefined);
      const puts = vi.spyOn(SqliteCheckpointSaver.prototype, "put");
      const writes = vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites");
      mockModel(KeyedAgent).thenReturnAlways(replyWith("ok"));

      const result = await execute(app, KeyedStart, MESSAGE, EXECUTION);

      const stored = storedBy(puts, writes);
      expect(result.status).toBe("finished");
      expect(stored).toContain("$agboss-sealed");
      expect(stored).not.toContain("ann@acme.io");
      puts.mockRestore();
      writes.mockRestore();
      vi.stubEnv("PII_APP_KEY", "shared-app-key");
    },
  );

  testWith(UnkeyedApplication, { storage: "listed" })(
    "without one nothing is sealed: the checkpoint holds what it held before",
    async ({ app, mockModel }) => {
      const puts = vi.spyOn(MemorySaver.prototype, "put");
      const writes = vi.spyOn(MemorySaver.prototype, "putWrites");
      mockModel(KeyedAgent).thenReturnAlways(replyWith("ok"));

      await execute(app, KeyedStart, MESSAGE, EXECUTION);

      const stored = storedBy(puts, writes);
      expect(stored).not.toContain("$agboss-sealed");
      expect(stored).toContain("ann@acme.io");
      puts.mockRestore();
      writes.mockRestore();
    },
  );
});
