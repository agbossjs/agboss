/**
 * #1468 — the parts the verbs and the stage stand on, tried alone: the store and the pin read from the process's own
 * environment, the refusal as the CLI says it, the registry a chain is read under, and the set of a suite as a custodian reads it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleOfRecords,
  holdoutReferenceOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
  type ChainAccess,
  type SuiteState,
} from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { worldOf } from "../../../agboss/tests/eval/holdout/support.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  accessOf,
  pinOfEnv,
  storeDirOf,
  unavailableOf,
  withRefusal,
} from "../../src/eval/holdout-access.js";
import { latestSetOf, requireTerminal } from "../../src/eval/holdout-custodian.js";
import { hasOpenSsh, world } from "./holdout-world.js";

const contextOf = (
  values: Record<string, string>,
  env: NodeJS.ProcessEnv,
  cwd = "/nowhere",
  tty?: boolean,
): CommandContext =>
  asFixture<CommandContext>({
    values,
    io: { cwd, env, trustedEnv: env, stdinIsTTY: tty },
  });

describe("the refusal as the CLI says it", () => {
  it("is the code, the exit kind, the reason in a sentence and the command that says more", () => {
    const error = unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.Stale }));
    expect(error).toBeInstanceOf(CliError);
    expect(error.kind).toBe("eval-blocked");
    expect(error.code).toBe("eval.holdout-unavailable");
    expect(error.message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (stale)",
    );
    expect(error.advice).toEqual({
      hint: "agboss holdout verify says what does not verify",
      nextCommand: "agboss holdout verify",
    });
  });

  it("turns the holdout's refusal into it, hands over a value, and lets any other error through", async () => {
    expect(await withRefusal(async () => 7)).toBe(7);
    const refused = await withRefusal(async () => {
      throw new HoldoutUnavailableError({ reason: HoldoutRefusal.NoStore });
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CliError);
    expect((refused as CliError).code).toBe("eval.holdout-unavailable");
    const other = new TypeError("a bug");
    await expect(
      withRefusal(async () => {
        throw other;
      }),
    ).rejects.toBe(other);
  });
});

describe("the store and the pin of the process's own environment", () => {
  it("names the store by the option, else by AGBOSS_HOLDOUT_STORE, and none by an empty one", () => {
    expect(storeDirOf(contextOf({ "holdout-store": "/a" }, { AGBOSS_HOLDOUT_STORE: "/b" }))).toBe(
      "/a",
    );
    expect(storeDirOf(contextOf({}, { AGBOSS_HOLDOUT_STORE: "/b" }))).toBe("/b");
    expect(storeDirOf(contextOf({}, {}))).toBeUndefined();
    expect(storeDirOf(contextOf({}, { AGBOSS_HOLDOUT_STORE: "" }))).toBeUndefined();
    expect(
      storeDirOf(contextOf({ "holdout-store": "" }, { AGBOSS_HOLDOUT_STORE: "/b" })),
    ).toBeUndefined();
  });

  it("requires a pin in CI only, and reads the checkpoint when there is one", () => {
    const id = `hr-${"a".repeat(32)}`;
    expect(pinOfEnv({})).toEqual({ pin: undefined, requirePin: false });
    expect(pinOfEnv({ AGBOSS_HOLDOUT_CHECKPOINT: "" }).pin).toBeUndefined();
    expect(pinOfEnv({ AGBOSS_HOLDOUT_CHECKPOINT: `3:${id}` }).pin).toEqual({
      minimumSequence: 3,
      minimumHead: id,
    });
    expect(
      Number.isNaN(pinOfEnv({ AGBOSS_HOLDOUT_CHECKPOINT: "nonsense" }).pin?.minimumSequence),
    ).toBe(true);
    for (const ci of ["true", "1", "yes", "TRUE"])
      expect(pinOfEnv({ CI: ci }).requirePin, ci).toBe(true);
    for (const ci of [undefined, "", "false", "0"])
      expect(pinOfEnv({ CI: ci }).requirePin, String(ci)).toBe(false);
  });
});

describe("a terminal for the custodian's key", () => {
  it("is asked of every custodian command, whatever the signing level", () => {
    const ask = (tty: boolean | undefined): void => {
      requireTerminal(contextOf({}, {}, "/", tty), "holdout burn", "agboss holdout burn --x");
    };
    expect(() => {
      ask(true);
    }).not.toThrow();
    for (const tty of [false, undefined])
      expect(() => {
        ask(tty);
      }).toThrowError(expect.objectContaining({ code: "usage.human-touch-required" }) as Error);
  });
});

describe("the set of a suite as a custodian reads it", () => {
  async function suiteOf() {
    const w = worldOf();
    const made = bundleOfRecords([{ name: "a" }, { name: "b" }]);
    if (!("bundle" in made)) throw new Error("a bundle");
    const bundle = made.bundle;
    await w.store.writeBundle(bundle.digest, bundle.text);
    const reference = holdoutReferenceOf(bundle.digest);
    const items = bundle.cases.map((one) => ({ id: one.id, surfaceHash: one.surfaceHash }));
    const suite = asFixture<SuiteState>({ latestReference: reference, latestItems: items });
    return { access: asFixture<ChainAccess>({ store: w.store }), suite, bundle, w };
  }

  it("is the set the store keeps under the digest at the end of the reference, held to what was signed", async () => {
    const { access, suite, bundle } = await suiteOf();
    expect(await latestSetOf(access, suite)).toEqual(bundle);
    const adapter = asFixture<SuiteState>({
      ...suite,
      latestReference: `s3://bucket/key@sha256:${bundle.digest}`,
    });
    expect(await latestSetOf(access, adapter)).toEqual(bundle);
  });

  it("refuses a set that is gone, swapped or not the one signed, and a store that cannot be read", async () => {
    const { access, suite, w } = await suiteOf();
    const reasons = async (a: ChainAccess, s: SuiteState): Promise<string> =>
      latestSetOf(a, s).then(
        () => "none",
        (error: unknown) => (error instanceof CliError ? error.message : "other"),
      );
    const words = (reason: string) =>
      `[eval.holdout-unavailable] the holdout is not available here (${reason})`;
    expect(await reasons(access, asFixture<SuiteState>({ ...suite, latestItems: [] }))).toBe(
      words("bundle-invalid"),
    );
    w.store.bundles.clear();
    expect(await reasons(access, suite)).toBe(words("bundle-invalid"));
    const broken = asFixture<ChainAccess>({
      store: {
        readBundle: async () => {
          throw new Error("denied");
        },
      },
    });
    expect(await reasons(broken, suite)).toBe(words("store-failed"));
  });
});

describe.skipIf(!hasOpenSsh)("the registry a chain is read under", () => {
  it("is refused where the project has none, or one that does not verify, and read where it only warns", async () => {
    const w = await world();
    const context = (env: NodeJS.ProcessEnv): CommandContext => contextOf({}, env, w.dir);
    const store = asFixture<ChainAccess["store"]>({});
    const access = accessOf(context({}), w.dir, store);
    expect(access.mode).toBe("ssh-key");
    expect(access.store).toBe(store);
    expect(access.now()).toBeInstanceOf(Date);
    expect(access.requirePin).toBe(false);
    // a warning (the root is pinned nowhere) does not refuse
    const unpinned = accessOf(
      contextOf(
        {},
        { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "agboss-holdout-pins-")) },
        w.dir,
      ),
      w.dir,
      store,
    );
    expect(unpinned.registry.findings.map((one) => one.severity)).toEqual(["warning"]);
    // a registry whose root is pinned to another: an error finding
    const refusal = (env: NodeJS.ProcessEnv, root = w.dir): string => {
      try {
        accessOf(contextOf({}, env, root), root, store);
        return "none";
      } catch (error) {
        return error instanceof CliError ? error.message : "other";
      }
    };
    expect(refusal({ AGBOSS_SIGNERS_ROOT: "0".repeat(64) })).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (state-invalid)",
    );
    expect(refusal({}, mkdtempSync(join(tmpdir(), "agboss-holdout-parts-")))).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (state-invalid)",
    );
  });
});
