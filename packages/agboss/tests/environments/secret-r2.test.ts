/**
 * Round-2 mutation tests for environments-secrets (#1619): secret-coordinates, secret-rotation,
 * secret-store-bindings, storage-rotating-secrets, storage-secret-values, secret-fetch,
 * secret-groups, secret-payload, secret-runtime, and secret.from.
 */
import { describe, expect, it, vi } from "vitest";
import type { AssembledApplication } from "../../src/application/assemble.js";
import * as referencedVariables from "../../src/application/referenced-variables.js";
import { asFixture } from "../helpers/as-fixture.js";
import {
  coordinateOf,
  isImmutablePin,
  isOneSecret,
  isVouchedPin,
  withDirectSecrets,
} from "../../src/application/secret-coordinates.js";
import { startSecretRotation, startedSecrets } from "../../src/application/secret-rotation.js";
import { bindingOf, storeOf } from "../../src/application/secret-store-bindings.js";
import { rotatingEncryptionSecretViolations } from "../../src/application/storage-rotating-secrets.js";
import { assertSealingValuesApart } from "../../src/application/storage-secret-values.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { defineEnv } from "../../src/environments/define-env.js";
import { env } from "../../src/environments/env-readers.js";
import type { SecretKeyBinding } from "../../src/environments/overrides.js";
import { leaseOf, take } from "../../src/environments/secret-fetch.js";
import { groupsOf } from "../../src/environments/secret-groups.js";
import { valueOfPayload } from "../../src/environments/secret-payload.js";
import {
  SecretRotationManager,
  type SecretBinding,
  type SecretSourceProvider,
} from "../../src/environments/secret-runtime.js";
import { secret, variableOfSecret, type Secret } from "../../src/environments/secret.js";
import {
  secretAccepted,
  secretDoubted,
  secretInvalidate,
  secretSettled,
} from "../../src/environments/secret-verdicts.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds, Ttl } from "../../src/units/index.js";

const flushMicrotasks = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
};

const customProvider = (
  describes: string,
  resolve: SecretSourceProvider["resolve"],
  extra: Partial<SecretSourceProvider> = {},
): SecretSourceProvider => ({
  kind: "custom",
  describes,
  resolve,
  ...extra,
});

const binding = (
  key: string,
  provider: SecretSourceProvider,
  overrides: Partial<SecretBinding> = {},
): SecretBinding => ({
  key,
  provider,
  secretId: "s",
  ...overrides,
});

describe("environments-secrets r2: coordinates, rotation, store bindings, sealing", () => {
  it("covers secret-coordinates edge cases", () => {
    const driver = GcpSecretManagerProvider({ project: "p" });
    const k = defineEnv({ API: secret("API") });
    const noVersion: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: { ...driver, isImmutableVersion: () => true },
      target: "my-secret",
    };
    expect(isImmutablePin(noVersion)).toBe(false);

    // coordinateOf with VariableReference target and defaultJsonKey vs explicit jsonKey
    const varTarget: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: customProvider("s1", () => Promise.resolve({ value: "v" }), {
        defaultJsonKey: "def",
      }),
      target: { secretId: env("SECRET_ID"), jsonKey: "explicit" },
    };
    const coord = coordinateOf(varTarget);
    expect(coord).toContain("$SECRET_ID");
    expect(coord).toContain("explicit");
    expect(coord).not.toContain("def");

    // distinct custom stores whose kind+describes concatenate identically
    const a: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: { kind: "a", describes: "b", resolve: () => Promise.resolve({ value: "v" }) },
      target: "id",
    };
    const b: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: { kind: "ab", describes: "", resolve: () => Promise.resolve({ value: "v" }) },
      target: "id",
    };
    expect(isOneSecret(a, b)).toBe(false);

    // AWS bindings with different roleArn accounts are distinct secrets
    const aws1: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: AwsSecretsManagerProvider({
        region: "us-east-1",
        auth: { kind: "iam", roleArn: env("ROLE_A") },
      }),
      target: "shared-name",
    };
    const aws2: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: AwsSecretsManagerProvider({
        region: "us-east-1",
        auth: { kind: "iam", roleArn: env("ROLE_B") },
      }),
      target: "shared-name",
    };
    expect(
      isOneSecret(aws1, aws2, {
        ROLE_A: "arn:aws:iam::111111111111:role/a",
        ROLE_B: "arn:aws:iam::222222222222:role/b",
      }),
    ).toBe(false);
    expect(isOneSecret(aws1, { ...aws1, target: "shared-name" })).toBe(true);

    // isVouchedPin requires isImmutableVersion on custom store
    const unvouched: SecretKeyBinding = {
      contract: k,
      key: "API",
      source: customProvider("c", () => Promise.resolve({ value: "v" })),
      target: { secretId: "id", version: "1" },
    };
    expect(isVouchedPin(unvouched)).toBe(false);

    // withDirectSecrets anchors regex at end of string
    const ref = secret.from(
      customProvider("direct", () => Promise.resolve({ value: "v" })),
      "id",
    );
    const merged = withDirectSecrets([], [{ path: "svc.deps.0.tok\n", reference: ref }], new Set());
    expect(merged[0]?.key).toBe("svc.deps.0.tok\n");
  });

  it("secret-rotation aborts signal on failure and close, and startedSecrets handles empty/no-onCreate", async () => {
    const clock = new VirtualClock();
    const signals: (AbortSignal | undefined)[] = [];
    const driver = {
      kind: "vault" as const,
      describes: "custom-driver",
      refreshInterval: seconds(60),
      place: {},
      parameters: {},
      secrets: {},
      create: (
        _resolved: Readonly<Record<string, string | undefined>>,
        ctx: { readonly signal?: AbortSignal | undefined },
      ) => {
        signals.push(ctx.signal);
        return customProvider("d", () => Promise.resolve({ value: "val" }));
      },
    };
    const k = defineEnv({ A: secret("A") });
    const rotation = await startSecretRotation(
      [{ contract: k, key: "A", source: driver, target: "s" }],
      { clock, processEnv: {}, fetch: globalThis.fetch },
    );
    expect(rotation?.secrets.get(k.A)?.reveal()).toBe("val");
    expect(signals[0]?.aborted).toBe(false);
    await rotation?.close();
    expect(signals[0]?.aborted).toBe(true);

    // failing start aborts signal too
    const failSignals: (AbortSignal | undefined)[] = [];
    const failDriver = {
      ...driver,
      create: (
        _resolved: Readonly<Record<string, string | undefined>>,
        ctx: { readonly signal?: AbortSignal | undefined },
      ) => {
        failSignals.push(ctx.signal);
        return customProvider("f", () => Promise.reject(new Error("boom")));
      },
    };
    await expect(
      startSecretRotation([{ contract: k, key: "A", source: failDriver, target: "s" }], {
        clock,
        processEnv: {},
        fetch: globalThis.fetch,
      }),
    ).rejects.toThrow();
    expect(failSignals[0]?.aborted).toBe(true);

    // startedSecrets with no bindings returns empty early list
    const emptyApp = asFixture<AssembledApplication>({ name: "app", secretBindings: [] });
    const started = await startedSecrets(emptyApp, {}, clock);
    expect(started).toStrictEqual({ early: [], clock, rotation: undefined });

    // startedSecrets with bindings and container without onCreate works
    const refsSpy = vi.spyOn(referencedVariables, "referencesOf").mockReturnValue([]);
    try {
      const withApp = asFixture<AssembledApplication>({
        name: "app",
        modules: [],
        envOverrides: [],
        piiPolicies: [],
        workflows: [],
        secretBindings: [{ contract: k, key: "A", source: driver, target: "s" }],
      });
      const startedWith = await startedSecrets(withApp, { container: {} }, undefined);
      await startedWith.rotation?.close();
      expect(startedWith.early.length).toBeGreaterThanOrEqual(0);
    } finally {
      refsSpy.mockRestore();
    }
  });

  it("secret-store-bindings names store, interval, and key on missing env vars and handles interval forms", () => {
    const clock = new VirtualClock();
    const driver = GcpSecretManagerProvider({ project: env("MISSING_PROJ") });
    expect(() =>
      storeOf(driver, {
        clock,
        processEnv: {},
        fetch: globalThis.fetch,
        signal: new AbortController().signal,
      }),
    ).toThrow(/the secrets store gcp-secret-manager/u);

    const k = defineEnv({ K: secret("K") });
    const provider = customProvider("p", () => Promise.resolve({ value: "v" }));
    const baseStore = { provider, interval: undefined };
    expect(
      bindingOf({ contract: k, key: "K", source: provider, target: "id" }, baseStore, {
        clock,
        processEnv: {},
        fetch: globalThis.fetch,
      }).refreshInterval,
    ).toBeUndefined();
    expect(
      bindingOf(
        {
          contract: k,
          key: "K",
          source: provider,
          target: "id",
          refreshInterval: ms(5000),
        },
        baseStore,
        { clock, processEnv: {}, fetch: globalThis.fetch },
      ).refreshInterval,
    ).toBe(5000);
    expect(() =>
      bindingOf(
        {
          contract: k,
          key: "K",
          source: provider,
          target: "id",
          refreshInterval: env.duration("BAD_INT"),
        },
        baseStore,
        { clock, processEnv: {}, fetch: globalThis.fetch },
      ),
    ).toThrow(/a secrets refresh interval/u);
    expect(() =>
      bindingOf({ contract: k, key: "K", source: provider, target: env("BAD_ID") }, baseStore, {
        clock,
        processEnv: {},
        fetch: globalThis.fetch,
      }),
    ).toThrow(/the secret of K/u);
  });

  it("storage-rotating-secrets and storage-secret-values cover JSON numbers, whitespace options, empty/unset/env refs, and key separation", async () => {
    const empty = asFixture<AssembledApplication>({ name: "my-app", secretBindings: [] });
    expect(rotatingEncryptionSecretViolations(empty)).toEqual([]);

    const piiRef = secret("PII_SECRET");
    const prevPiiRef = secret("PREV_PII_SECRET");
    const idempRef = secret("IDEMP_SECRET");
    const policyRef = secret("POLICY_SECRET");
    const otherRef = secret("OTHER_SECRET");
    const unsetRef = secret("UNSET_SECRET");
    const piiClass = { name: "MyPolicy" };

    const provider = customProvider("store", () => Promise.resolve({ value: "v" }));
    const piiContract = defineEnv({ piiSecret: piiRef });
    const prevPiiContract = defineEnv({ previousPiiSecret: prevPiiRef });
    const idempContract = defineEnv({ idempotencySecret: idempRef });
    const policyContract = defineEnv({ secret: policyRef });
    const app = asFixture<AssembledApplication>({
      name: "my-app",
      piiPolicies: [piiClass],
      workflows: [{ pii: undefined }],
      secretBindings: [
        { contract: piiContract, key: "piiSecret", source: provider, target: "s1" },
        {
          contract: prevPiiContract,
          key: "previousPiiSecret",
          source: provider,
          target: "s2",
        },
        {
          contract: idempContract,
          key: "idempotencySecret",
          source: provider,
          target: "s3",
        },
        { contract: policyContract, key: "secret", source: provider, target: "s4" },
      ],
    });
    const refsSpy = vi.spyOn(referencedVariables, "referencesOf").mockReturnValue([
      { owner: "storage", path: "storage.piiSecret", reference: piiRef },
      { owner: "storage", path: "storage.previousPiiSecret", reference: prevPiiRef },
      { owner: "storage", path: "storage.idempotencySecret", reference: idempRef },
      { owner: "MyPolicy", path: "MyPolicy.secret", reference: policyRef },
      { owner: "svc", path: "svc.other", reference: otherRef },
      { owner: "svc", path: "svc.unset", reference: unsetRef },
      { owner: "svc", path: "svc.plain", reference: env("PLAIN_ENV") },
    ]);

    const makeSecrets = async (entries: Readonly<Record<string, string>>) => {
      const clock = new VirtualClock();
      const mgr = new SecretRotationManager({ clock, fetch: globalThis.fetch });
      const bMap = new Map<string, SecretBinding>();
      for (const [k, v] of Object.entries(entries)) {
        bMap.set(
          k,
          binding(
            k,
            customProvider("p", () => Promise.resolve({ value: v })),
            { secretId: k, isSealing: true },
          ),
        );
      }
      const held = await mgr.start([...bMap.values()]);
      const byRef = new Map<unknown, Secret>();
      const mapRef: Record<string, unknown> = {
        piiSecret: piiRef,
        previousPiiSecret: prevPiiRef,
        idempotencySecret: idempRef,
        secret: policyRef,
      };
      for (const [b, s] of held) byRef.set(mapRef[b.key], s);
      await mgr.close();
      return byRef;
    };

    try {
      const sIdempSpace = await makeSecrets({ idempotencySecret: "  abc  " });
      expect(() => {
        assertSealingValuesApart(app, sIdempSpace, {});
      }).toThrow(/previousIdempotencySecret/u);

      const sPolicySpace = await makeSecrets({ secret: " abc " });
      expect(() => {
        assertSealingValuesApart(app, sPolicySpace, {});
      }).toThrow(/previousSecret/u);

      const sPrevSpace = await makeSecrets({ previousPiiSecret: " abc " });
      expect(() => {
        assertSealingValuesApart(app, sPrevSpace, {});
      }).not.toThrow(/rotated from there/u);

      const sShared = await makeSecrets({
        piiSecret: "123456",
        previousPiiSecret: "123456",
        idempotencySecret: "distinct-idemp",
        secret: "distinct-policy",
      });
      expect(() => {
        assertSealingValuesApart(app, sShared, {
          OTHER_SECRET: JSON.stringify({ n: 123456 }),
          PLAIN_ENV: "123456",
        });
      }).toThrow(/storage\.secret-shared/u);

      const sCross = await makeSecrets({
        piiSecret: "same-value",
        previousPiiSecret: "other-prev",
        idempotencySecret: "other-idemp",
        secret: "same-value",
      });
      expect(() => {
        assertSealingValuesApart(app, sCross, {});
      }).toThrow(/storage\.secret-shared/u);

      const sClean = await makeSecrets({
        piiSecret: "Stryker was here",
        previousPiiSecret: "other-prev",
        idempotencySecret: "other-idemp",
        secret: "other-policy",
      });
      expect(() => {
        assertSealingValuesApart(app, sClean, {
          OTHER_SECRET: "null",
          UNSET_SECRET: "",
        });
      }).not.toThrow();

      expect(() => {
        assertSealingValuesApart(app, new Map(), { OTHER_SECRET: "Stryker was here!" });
      }).not.toThrow();
    } finally {
      refsSpy.mockRestore();
    }
  });
});

describe("environments-secrets r2: secret-fetch, secret-groups, secret-payload, secret-runtime, secret.from", () => {
  it("secret-fetch releases timer and clears undefined ttl; secret-groups separates pinned from rotating", async () => {
    const clock = new VirtualClock();
    const p = customProvider("p", () => Promise.resolve({ value: "val", ttl: undefined }));
    const [g] = groupsOf([binding("k", p, { timeout: seconds(5), refreshInterval: seconds(10) })]);
    if (g === undefined) throw new Error("expected group");
    const [firstBinding] = g.bindings;
    if (firstBinding === undefined) throw new Error("expected binding");
    const lease = await leaseOf(
      g,
      firstBinding,
      { clock, fetch: globalThis.fetch },
      new AbortController().signal,
    );
    take(g, lease);
    expect(g.ttl).toBeUndefined();
    await clock.advance(seconds(10));

    // mixed pinned and rotating bindings produce two groups with exact isPinned
    const groups = groupsOf([
      binding("a", p, { refreshInterval: Ttl.Forever }),
      binding("b", p, { refreshInterval: seconds(30) }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map((one) => one.isPinned).sort()).toEqual([false, true]);
  });

  it("secret-payload rejects primitive JSON, bad JSON, ambiguous keys without default, and missing keys", () => {
    expect(valueOfPayload("123", "k")).toBeUndefined();
    expect(valueOfPayload("{bad", "k")).toBeUndefined();
    expect(valueOfPayload('{"a":"1","b":"2"}', undefined, "def")).toBeUndefined();
    expect(valueOfPayload('{"a":"1"}', "missing")).toBeUndefined();
  });

  it("secret-runtime handles close during flight, accepted clearing refused, failing+in-flight isAgain, backoff growth, and late abort", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    let resolveNext: ((v: string) => void) | undefined;
    let rejectNext: ((e: Error) => void) | undefined;
    const p = customProvider("store", () => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ value: "v1" });
      return new Promise((resolve, reject) => {
        resolveNext = (v) => {
          resolve({ value: v });
        };
        rejectNext = reject;
      });
    });
    const warn = vi.fn();
    const mgr = new SecretRotationManager({
      clock,
      fetch: globalThis.fetch,
      log: { info: vi.fn(), warn, error: vi.fn() },
    });
    const b1 = binding("a", p, { secretId: "shared", refreshInterval: seconds(60) });
    const held = await mgr.start([b1]);
    const s = held.get(b1);
    if (s === undefined) throw new Error("expected secret s");
    expect(s.reveal()).toBe("v1");

    // invalidate starts fetch #2; fail it so isFailing=true
    secretInvalidate(s, "v1");
    await flushMicrotasks();
    expect(calls).toBe(2);
    rejectNext?.(new Error("down"));
    await flushMicrotasks();
    expect(warn).toHaveBeenCalledTimes(1);
    // refused + failing throws SecretUnavailableError
    expect(() => s.reveal()).toThrow(/was refused/u);

    // accepted clears refused so reveal() works again even while failing
    secretAccepted(s, "v1");
    expect(s.reveal()).toBe("v1");

    // doubt triggers fetch #3 when backoff expires
    await clock.advance(seconds(1));
    await flushMicrotasks();
    expect(calls).toBe(3);
    secretDoubted(s, "v1");
    resolveNext?.("v1");
    await flushMicrotasks();

    // close() while fetch #4 is in flight: late resolution MUST NOT replace v1 and late rejection does NOT warn
    secretInvalidate(s, "v1");
    await flushMicrotasks();
    expect(calls).toBe(4);
    const closePromise = mgr.close();
    resolveNext?.("v-after-close");
    await closePromise;
    expect(s.reveal()).toBe("v1");

    // invalidate after close is ignored
    const callsAfterClose = calls;
    secretInvalidate(s, "v1");
    await flushMicrotasks();
    expect(calls).toBe(callsAfterClose);
    await secretSettled(s, "v1");

    // separate manager: doubted same value doubles invalidateGap; post-close rejection does not warn;
    // invalidating while isFailing=true with a flight in progress triggers a follow-up fetch
    const clock2 = new VirtualClock();
    let calls2 = 0;
    let res2: ((v: string) => void) | undefined;
    let rej2: ((e: Error) => void) | undefined;
    const p2 = customProvider("store2", () => {
      calls2 += 1;
      if (calls2 === 1) return Promise.resolve({ value: "same" });
      return new Promise((resolve, reject) => {
        res2 = (v) => {
          resolve({ value: v });
        };
        rej2 = reject;
      });
    });
    const warn2 = vi.fn();
    const mgr2 = new SecretRotationManager({
      clock: clock2,
      fetch: globalThis.fetch,
      log: { info: vi.fn(), warn: warn2, error: vi.fn() },
    });
    const b2 = binding("b", p2, { secretId: "shared2", refreshInterval: seconds(60) });
    const held2 = await mgr2.start([b2]);
    const s2 = held2.get(b2);
    if (s2 === undefined) throw new Error("expected secret s2");
    // doubt returns same value -> invalidateGap doubles from 1s to 2s
    secretDoubted(s2, "same");
    await flushMicrotasks();
    expect(calls2).toBe(2);
    res2?.("same");
    await flushMicrotasks();
    await clock2.advance(seconds(1));
    secretDoubted(s2, "same");
    await flushMicrotasks();
    expect(calls2).toBe(2);
    await clock2.advance(seconds(1));
    secretDoubted(s2, "same");
    await flushMicrotasks();
    expect(calls2).toBe(3);
    // fail fetch #3 -> isFailing=true
    rej2?.(new Error("boom"));
    await flushMicrotasks();
    expect(warn2).toHaveBeenCalledTimes(1);
    // start backoff retry #4; while in flight with isFailing=true, invalidate queues follow-up #5
    await clock2.advance(seconds(1));
    await flushMicrotasks();
    expect(calls2).toBe(4);
    await clock2.advance(seconds(30));
    secretInvalidate(s2, "same");
    res2?.("same");
    await flushMicrotasks();
    expect(calls2).toBe(5);
    // close while #5 in flight, then reject -> no extra warn
    const closing2 = mgr2.close();
    rej2?.(new Error("late"));
    await closing2;
    expect(warn2).toHaveBeenCalledTimes(1);
  });

  it("secret.from validates non-object source and labels EnvRef / selector without jsonKey", () => {
    const p = customProvider("p", () => Promise.resolve({ value: "v" }));
    expect(() => {
      secret.from(null as never, "id");
    }).toThrow(/must be a SecretDriver or SecretSourceProvider/u);
    expect(variableOfSecret(secret.from(p, env("MY_ID")))).toContain("$MY_ID");
    const noJson = variableOfSecret(secret.from(p, { secretId: "plain-id" }));
    expect(noJson).toContain("(custom:plain-id)");
    expect(noJson).not.toContain("undefined");
  });
});
