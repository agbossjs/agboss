/**
 * #1401: the checkpointer is sealed only when the application names its `piiSecret` and the key is not an
 * instance's own; the rotation's previous key goes with it.
 */
import { MemorySaver } from "../../src/langchain-adapter/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { SealingCheckpointSaver } from "../../src/app/sealed-checkpointer.js";
import { sealedInfrastructureOf } from "../../src/application/sealed-infrastructure.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";

const infrastructure = asFixture<Infrastructure>({
  checkpointer: new MemorySaver(),
  other: "kept",
});
const assembledWith = (piiSecret: string | undefined, hasDatabase = true) =>
  ({
    storage: hasDatabase ? { database: { meta: { piiSecret } } } : { database: undefined },
  }) as never;

describe("#1401: sealedInfrastructureOf", () => {
  it("an instance's own key seals nothing, even with a piiSecret named", () => {
    const out = sealedInfrastructureOf(
      infrastructure,
      { key: "k", isInstanceKey: true },
      assembledWith("secret"),
    );

    expect(out).toBe(infrastructure);
  });

  it("no piiSecret named seals nothing, with or without a database or storage", () => {
    const key = { key: "k", isInstanceKey: false };

    expect(sealedInfrastructureOf(infrastructure, key, assembledWith(undefined))).toBe(
      infrastructure,
    );
    expect(sealedInfrastructureOf(infrastructure, key, assembledWith(undefined, false))).toBe(
      infrastructure,
    );
    expect(sealedInfrastructureOf(infrastructure, key, { storage: undefined } as never)).toBe(
      infrastructure,
    );
  });

  it("a named piiSecret under the application's key wraps the checkpointer and keeps the rest of the infrastructure", () => {
    const out = sealedInfrastructureOf(
      infrastructure,
      { key: "k", isInstanceKey: false, previousKey: "old" },
      assembledWith("secret"),
    );

    expect(out).not.toBe(infrastructure);
    expect(out.checkpointer).toBeInstanceOf(SealingCheckpointSaver);
    // #1529: an operator's directive is sealed under the same key and its rotation
    expect(out.steerSeal).toStrictEqual({ key: "k", previousKey: "old" });
    expect(infrastructure.steerSeal).toBeUndefined();
    expect(asFixture<{ other: string }>(out).other).toBe("kept");
    expect(infrastructure.checkpointer).toBeInstanceOf(MemorySaver);
  });
});
