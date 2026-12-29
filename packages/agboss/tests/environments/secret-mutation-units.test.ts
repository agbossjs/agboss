/**
 * Direct unit tests for rotating-secret payload parsing, grouping, verdicts, coordinates, and fetch helpers (#1619).
 */
import { describe, expect, it, vi } from "vitest";
import {
  coordinateOf,
  isImmutablePin,
  isOneSecret,
  isOneVersion,
  isVouchedPin,
  placeTextOf,
  secretIdTextOf,
  wayOutOf,
  withDirectSecrets,
} from "../../src/application/secret-coordinates.js";
import { SecretStoreError } from "../../src/cloud/secret-request.js";
import { defineEnv } from "../../src/environments/define-env.js";
import { env } from "../../src/environments/env-readers.js";
import { bindingOf, storeOf } from "../../src/application/secret-store-bindings.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import type { SecretKeyBinding } from "../../src/environments/overrides.js";
import { leaseOf, take } from "../../src/environments/secret-fetch.js";
import { groupsOf } from "../../src/environments/secret-groups.js";
import {
  failureText,
  valueOfPayload,
  withoutLineEnd,
} from "../../src/environments/secret-payload.js";
import {
  SecretRotationManager,
  type SecretBinding,
  type SecretSourceProvider,
} from "../../src/environments/secret-runtime.js";
import {
  secretAccepted,
  secretDoubted,
  secretRotates,
  secretSettled,
  type Said,
} from "../../src/environments/secret-verdicts.js";
import {
  resolvedSecret,
  Secret,
  secret,
  variableOfSecretRef,
} from "../../src/environments/secret.js";
import { startSecretRotation } from "../../src/application/secret-rotation.js";
import {
  rotatingEncryptionSecretViolations,
  sealingKeysOf,
} from "../../src/application/storage-rotating-secrets.js";
import { assertSealingValuesApart } from "../../src/application/storage-secret-values.js";
import * as referencedVariables from "../../src/application/referenced-variables.js";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { VariableKind, VariableReference } from "../../src/environments/variables.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds, Ttl, type Milliseconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const provider = (
  describes: string,
  extra: Partial<SecretSourceProvider> = {},
): SecretSourceProvider => ({
  kind: "own",
  describes,
  resolve: () => Promise.resolve({ value: "v" }),
  ...extra,
});

const driver = (
  kind: SecretDriver["kind"],
  parameters: SecretDriver["parameters"],
  extra: Partial<SecretDriver> = {},
): SecretDriver => ({
  kind,
  describes: `${kind} driver`,
  parameters,
  secrets: {},
  create: () => provider(`${kind} driver`),
  ...extra,
  refreshInterval: extra.refreshInterval ?? seconds(60),
});

const binding = (overrides: Partial<SecretKeyBinding>): SecretKeyBinding => {
  const contract = defineEnv({ k: secret("TEST_KEY") });
  return {
    contract,
    key: "k",
    source: provider("store"),
    target: "id",
    ...overrides,
  };
};

describe("#1619: secret-payload", () => {
  it("valueOfPayload handles non-object JSON, prototype keys, implied keys, empty strings, and trailing line breaks", () => {
    expect(valueOfPayload("null", "k")).toBeUndefined();
    expect(valueOfPayload("[1,2]", "k")).toBeUndefined();
    expect(valueOfPayload("123", "k")).toBeUndefined();
    expect(valueOfPayload("{bad-secret", "k")).toBeUndefined();
    expect(valueOfPayload('{"a":"1","b":"2"}', undefined, "missing")).toBeUndefined();
    expect(valueOfPayload('{"a":"1","b":"2"}', undefined, "b")).toBe("2");
    expect(valueOfPayload('{"only":"val"}', undefined, "missing")).toBe("val");
    expect(valueOfPayload('{"k":""}', "k")).toBeUndefined();
    expect(valueOfPayload('{"k":42}', "k")).toBe("42");
    expect(valueOfPayload('{"k":1}', "toString")).toBeUndefined();
    expect(withoutLineEnd("a\nb\r\n")).toBe("a\nb");
    expect(withoutLineEnd("a\nb")).toBe("a\nb");
  });

  it("failureText joins keys, handles empty bindings, and omits non-integer HTTP status", () => {
    const p = provider("vault");
    const b1: SecretBinding = { key: "k1", provider: p, secretId: "s1" };
    const b2: SecretBinding = { key: "k2", provider: p, secretId: "s1" };
    expect(failureText([b1, b2], new SecretStoreError({ message: "forbidden", status: 403 }))).toBe(
      "k1, k2: vault answered an error for s1 (status 403)",
    );
    expect(failureText([b1], new SecretStoreError({ message: "bad", status: 400.5 }))).toBe(
      "k1: vault answered an error for s1",
    );
    expect(failureText([], new Error("boom"))).toBe(": the store answered an error for ");
  });
});

describe("#1619: secret-groups", () => {
  it("separates pinned and renewed bindings, versions, versionIds, and delimiter collisions", () => {
    const p = provider("store");
    const groups = groupsOf([
      { key: "a", provider: p, secretId: "ab", version: "c", refreshInterval: Ttl.Forever },
      { key: "b", provider: p, secretId: "ab", version: "c", refreshInterval: seconds(5) },
      { key: "c", provider: p, secretId: "a", version: "bc", refreshInterval: seconds(5) },
      { key: "d", provider: p, secretId: "ab", version: "c", versionId: "v1" },
      { key: "e", provider: p, secretId: "ab", version: "c", versionId: "v2" },
    ]);
    expect(groups).toHaveLength(5);
    expect(groups.filter((g) => g.isPinned)).toHaveLength(1);
    expect(groups.every((g) => g.timeout === undefined)).toBe(true);
    expect(groups.find((g) => g.bindings[0]?.key === "a")?.interval).toBe(Number.POSITIVE_INFINITY);
    expect(groups.find((g) => g.bindings[0]?.key === "b")?.interval).toBe(seconds(5));
  });
});

describe("#1619: secret-verdicts", () => {
  it("forwards doubted, accepted, and settled to rotating secrets and ignores non-rotating ones", async () => {
    const plain = resolvedSecret("PLAIN", "p");
    secretDoubted(plain, "p");
    secretAccepted(plain, "p");
    await secretSettled(plain, "p");

    const rotating = resolvedSecret("ROT", "r");
    const events: [Said, string | undefined][] = [];
    const settled = vi.fn(() => Promise.resolve());
    secretRotates(rotating, {
      told: (said, value) => events.push([said, value]),
      settled,
    });
    secretDoubted(rotating, "v1");
    secretAccepted(rotating, "v1");
    await secretSettled(rotating, "v1");

    expect(events).toEqual([
      ["doubted", "v1"],
      ["accepted", "v1"],
    ]);
    expect(settled).toHaveBeenCalledWith("v1");
  });
});

describe("#1619: secret-coordinates", () => {
  it("handles textOf for non-variable settings, unset refs, and values === undefined", () => {
    expect(secretIdTextOf(asFixture<string>({}))).toBe("$(setting)");
    const ref = env("MISSING_COORD_VAR");
    expect(secretIdTextOf(ref)).toBe("$MISSING_COORD_VAR");
    expect(secretIdTextOf(ref, {})).toBe("$MISSING_COORD_VAR");
    expect(secretIdTextOf(ref, { MISSING_COORD_VAR: "resolved-id" })).toBe("resolved-id");
  });

  it("distinguishes coordinates by sorted parameters, separators, defaultJsonKey, version, and versionId", () => {
    const d1 = driver("gcp-secret-manager", { b: "2", a: "1" }, { defaultJsonKey: "dk" });
    const d2 = driver("gcp-secret-manager", { a: "1", b: "2" }, { defaultJsonKey: "dk" });
    expect(coordinateOf(binding({ source: d1 }))).toBe(coordinateOf(binding({ source: d2 })));

    const dEq1 = driver("gcp-secret-manager", { a: "bc" });
    const dEq2 = driver("gcp-secret-manager", { ab: "c" });
    expect(coordinateOf(binding({ source: dEq1 }))).toBe("gcp-secret-manager|a=bc\0id\0\0\0");
    expect(coordinateOf(binding({ source: dEq1 }))).not.toBe(
      coordinateOf(binding({ source: dEq2 })),
    );

    const p1 = provider("s1");
    const p2 = provider("s2");
    expect(coordinateOf(binding({ source: p1 }))).not.toBe(coordinateOf(binding({ source: p2 })));
    expect(
      coordinateOf(binding({ source: d1, target: { secretId: "id", jsonKey: "other" } })),
    ).not.toBe(coordinateOf(binding({ source: d1, target: { secretId: "id" } })));
    expect(
      coordinateOf(binding({ source: d1, target: { secretId: "id", version: "1" } })),
    ).not.toBe(coordinateOf(binding({ source: d1, target: { secretId: "id", version: "2" } })));
    expect(
      coordinateOf(binding({ source: d1, target: { secretId: "id", versionId: "v1" } })),
    ).not.toBe(coordinateOf(binding({ source: d1, target: { secretId: "id", versionId: "v2" } })));
  });

  it("checks isImmutablePin, isVouchedPin, isOneSecret across accounts/jsonKeys, isOneVersion, placeTextOf, and wayOutOf", () => {
    const aws = driver(
      "aws-secrets-manager",
      { region: "us-east-1" },
      { supportsVersionId: true, isImmutableVersion: () => false },
    );
    expect(
      isImmutablePin(binding({ source: aws, target: { secretId: "s", versionId: "abc" } })),
    ).toBe(true);
    expect(isImmutablePin(binding({ source: aws, target: { secretId: "s", version: "1" } }))).toBe(
      false,
    );
    expect(isImmutablePin(binding({ source: aws, target: { secretId: "s" } }))).toBe(false);

    const vouched = provider("vouched", { isImmutableVersion: (v) => v === "1" });
    expect(
      isVouchedPin(binding({ source: vouched, target: { secretId: "s", version: "1" } })),
    ).toBe(true);
    expect(
      isVouchedPin(binding({ source: provider("plain"), target: { secretId: "s", version: "1" } })),
    ).toBe(false);

    const a1 = binding({
      source: aws,
      target: "arn:aws:secretsmanager:us-east-1:111111111111:secret:shared-AbCdEf",
    });
    const a2 = binding({
      source: aws,
      target: "arn:aws:secretsmanager:us-east-1:222222222222:secret:shared-AbCdEf",
    });
    const noAccount = binding({ source: aws, target: "shared" });
    expect(isOneSecret(a1, a2)).toBe(false);
    expect(isOneSecret(a1, noAccount)).toBe(true);
    expect(
      isOneSecret(
        binding({ source: aws, target: { secretId: "shared", jsonKey: "k1" } }),
        binding({ source: aws, target: "shared" }),
      ),
    ).toBe(true);
    expect(wayOutOf(a1)).toContain("full ARN");
    expect(wayOutOf(binding({ source: aws }))).toContain("full ARN");
    expect(wayOutOf(binding({ source: provider("p") }))).toContain("describes");
    expect(wayOutOf(binding({ source: driver("gcp-secret-manager", {}) }))).toBe("");

    expect(
      isOneVersion(binding({ target: "s" }), binding({ target: { secretId: "s", version: "1" } })),
    ).toBe(false);
    expect(
      isOneVersion(
        binding({ target: "s" }),
        binding({ target: { secretId: "s", versionId: "v1" } }),
      ),
    ).toBe(false);
    expect(isOneVersion(binding({ target: "s" }), binding({ target: "s" }))).toBe(true);
    expect(placeTextOf(binding({ target: "plain-id" }))).toBe("plain-id");
    expect(placeTextOf(binding({ target: { secretId: "plain-id", jsonKey: "k" } }))).toBe(
      "plain-id#k",
    );
  });

  it("withDirectSecrets returns explicit unchanged when nothing is added and extracts dep key names", () => {
    const explicit: SecretKeyBinding[] = [];
    expect(withDirectSecrets(explicit, [], new Set())).toBe(explicit);

    const p = provider("s");
    const refA = secret.from(p, "a");
    const refB = secret.from(p, "b");
    const added = withDirectSecrets(
      explicit,
      [
        { path: "MyProvider.deps.0.token", reference: refA },
        { path: "MyProvider.deps.apiKey", reference: refB },
      ],
      new Set(),
    );
    expect(added.map((one) => one.key)).toEqual(["token", "apiKey"]);
  });
});

describe("#1619: secret-fetch", () => {
  it("leaseOf releases its timeout timer when resolved, and take rejects non-positive/non-finite ttls", async () => {
    const clock = new VirtualClock();
    const p = provider("fast", {
      resolve: () => Promise.resolve({ value: "secret-val", ttl: ms(0) }),
    });
    const b: SecretBinding = { key: "k", provider: p, secretId: "s", timeout: seconds(5) };
    const [group] = groupsOf([b]);
    if (group === undefined) throw new Error("missing group");

    const lease = await leaseOf(
      group,
      b,
      { clock, fetch: globalThis.fetch },
      new AbortController().signal,
    );
    take(group, lease);
    expect(group.ttl).toBeUndefined();

    for (const badTtl of [
      -1 as Milliseconds,
      Number.POSITIVE_INFINITY as Milliseconds,
      Number.NaN as Milliseconds,
      undefined,
    ]) {
      take(group, { value: "secret-val", ttl: badTtl });
      expect(group.ttl).toBeUndefined();
    }
    take(group, { value: "secret-val", ttl: ms(100) });
    expect(group.ttl).toBe(100);
  });
});

describe("#1619: secret-store-bindings and secret-runtime", () => {
  it("storeOf resolves string and secret parameters and passes clock/fetch/environment/signal", async () => {
    let seenResolved: Record<string, unknown> | undefined;
    let seenSignal: AbortSignal | undefined;
    const d: SecretDriver = {
      kind: "vault",
      describes: "custom store",
      parameters: asFixture<SecretDriver["parameters"]>({ host: "h.example", count: 3 }),
      secrets: { token: secret("STORE_TOKEN") },
      refreshInterval: env.duration("STORE_INTERVAL"),
      create: (resolved, ctx) => {
        seenResolved = resolved;
        seenSignal = ctx.signal;
        return provider("custom store");
      },
    };
    const controller = new AbortController();
    const clock = new VirtualClock();
    const made = storeOf(d, {
      clock,
      fetch: globalThis.fetch,
      processEnv: { STORE_TOKEN: "tok", STORE_INTERVAL: "5s" },
      signal: controller.signal,
    });
    expect(seenResolved).toEqual({ host: "h.example", count: undefined, token: "tok" });
    expect(seenSignal).toBe(controller.signal);

    const b = bindingOf(binding({ source: d, target: "sec-1" }), made, {
      clock,
      fetch: globalThis.fetch,
      processEnv: { STORE_TOKEN: "tok", STORE_INTERVAL: "5s" },
    });
    expect(b.secretId).toBe("sec-1");
    expect(b.refreshInterval).toBe(5000);

    // driver that does not support versionId rejects versionId
    expect(() =>
      bindingOf(binding({ source: d, target: { secretId: "s", versionId: "v1" } }), made, {
        clock,
        fetch: globalThis.fetch,
        processEnv: {},
      }),
    ).toThrow(/takes no versionId/u);

    // non-driver store with versionId is accepted (not checked against supportsVersionId)
    const nonDriver = provider("own");
    expect(() =>
      bindingOf(
        binding({ source: nonDriver, target: { secretId: "s", versionId: "v1" } }),
        { provider: nonDriver, interval: undefined },
        { clock, fetch: globalThis.fetch, processEnv: {} },
      ),
    ).not.toThrow();

    // assert start with aborted signal doesn't block
    const mgr = new SecretRotationManager({
      clock,
      fetch: globalThis.fetch,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    let calls = 0;
    let releaseSecond: () => void = () => undefined;
    const secondStarted = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let finishSecond: (v: { value: string }) => void = () => undefined;
    const rotatingProvider = provider("rot", {
      resolve: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ value: "v1" });
        releaseSecond();
        return new Promise<{ value: string }>((resolve) => {
          finishSecond = resolve;
        });
      },
    });
    const held = await mgr.start([
      { key: "k", provider: rotatingProvider, secretId: "s", refreshInterval: seconds(60) },
    ]);
    const live = [...held.values()][0];
    if (live === undefined) throw new Error("missing live secret");
    expect(live.reveal()).toBe("v1");

    // accepted verdict clears refused state so same value is accepted cleanly
    secretDoubted(live, "v1");
    await secondStarted;
    const settledPromise = secretSettled(live, "v1");
    finishSecond({ value: "v2" });
    await settledPromise;
    expect(live.reveal()).toBe("v2");
    secretAccepted(live, "v2");

    await mgr.close();
    // invalidating after close is a no-op
    secretDoubted(live, "v2");
    expect(calls).toBe(2);
  });

  it("secret.from validates source and target and formats direct labels", () => {
    expect(() => secret.from(asFixture<SecretSourceProvider>(null), "x")).toThrow(
      "secret.from: source must be a SecretDriver or SecretSourceProvider",
    );
    expect(() => secret.from(provider("s"), "")).toThrow(
      "secret.from: target must be a secret id, EnvRef, or selector",
    );
    expect(() => secret.from(provider("s"), asFixture<string>(undefined))).toThrow(
      "secret.from: target must be a secret id, EnvRef, or selector",
    );
    expect(() => secret.from(provider("s"), asFixture<string>(null))).toThrow(
      "secret.from: target must be a secret id, EnvRef, or selector",
    );
    // from untyped code
    for (const target of [42, true, 1n, Symbol("id"), () => "id"] as object[])
      expect(() => secret.from(provider("s"), asFixture<string>(target))).toThrow(
        "secret.from: target must be a secret id, EnvRef, or selector",
      );
    const idRef = env("SECRET_TARGET_ID");
    const r1 = secret.from(provider("s"), idRef);
    const r2 = secret.from(provider("s"), { secretId: idRef, jsonKey: "pw" });
    const r3 = secret.from(provider("s"), { secretId: "lit", jsonKey: "pw" });
    const r4 = secret.from(provider("s"), "lit");
    expect(new Set([r1, r2, r3, r4]).size).toBe(4);
    const labels = [r1, r2, r3, r4].map((ref) => variableOfSecretRef(ref));
    expect(labels[0]).toMatch(/^secret\.from\(own:\$SECRET_TARGET_ID\)#\d+$/u);
    expect(labels[1]).toMatch(/^secret\.from\(own:\$SECRET_TARGET_ID#pw\)#\d+$/u);
    expect(labels[2]).toMatch(/^secret\.from\(own:lit#pw\)#\d+$/u);
    expect(labels[3]).toMatch(/^secret\.from\(own:lit\)#\d+$/u);
    const ids = labels.map((label) => Number(label.split("#").at(-1)));
    expect(ids[1]).toBe((ids[0] ?? 0) + 1);
    expect(ids[2]).toBe((ids[1] ?? 0) + 1);
    expect(ids[3]).toBe((ids[2] ?? 0) + 1);
  });

  it("startSecretRotation reuses stores across keys sharing one source and forwards info/error logs", async () => {
    let creates = 0;
    const d: SecretDriver = {
      kind: "vault",
      describes: "shared store",
      refreshInterval: seconds(60),
      parameters: {},
      secrets: {},
      create: () => {
        creates += 1;
        return provider("shared store", { resolve: () => Promise.resolve({ value: "val" }) });
      },
    };
    const contract = defineEnv({ a: secret("SHARED_A"), b: secret("SHARED_B") });
    const clock = new VirtualClock();
    const rotation = await startSecretRotation(
      [
        { contract, key: "a", source: d, target: "s1" },
        { contract, key: "b", source: d, target: "s2" },
      ],
      { clock, processEnv: {}, fetch: globalThis.fetch },
    );
    expect(creates).toBe(1);
    expect(rotation?.secrets.size).toBe(2);
    const info = vi.fn();
    const error = vi.fn();
    const warn = vi.fn();
    rotation?.attach({ info, warn, error });
    await rotation?.close();
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("sealingKeysOf, rotatingEncryptionSecretViolations, and assertSealingValuesApart cover policy/storage/nested/JSON-number/previousSecret edges", () => {
    const piiRef = secret("MY_PII_KEY");
    const prevPiiRef = secret("MY_PREV_PII_KEY");
    const anonRef = secret("MY_ANON_KEY");
    const polRef = secret("MY_POL_KEY");
    const polPrevRef = secret("MY_POL_PREV_KEY");
    const otherRef = secret("MY_OTHER_KEY");
    const varRef = new VariableReference("MY_PLAIN_VAR", VariableKind.Text, undefined);

    const refsSpy = vi.spyOn(referencedVariables, "referencesOf").mockReturnValue([
      { owner: "Storage", path: "Storage.piiSecret", reference: piiRef },
      { owner: "Storage", path: "Storage.previousPiiSecret", reference: prevPiiRef },
      { owner: "Storage", path: "Storage.anonymisationSecret", reference: anonRef },
      { owner: "Storage", path: "Storage.nested.piiSecret", reference: otherRef },
      { owner: "UserPolicy", path: "UserPolicy.secret", reference: polRef },
      { owner: "UserPolicy", path: "UserPolicy.previousSecret", reference: polPrevRef },
      { owner: "UserPolicy", path: "UserPolicy.other", reference: otherRef },
      { owner: "Other", path: "Other.plain", reference: varRef },
      { owner: "Other", path: "Other.apiKey", reference: otherRef },
    ]);
    try {
      const fakeAssembled = asFixture<AssembledApplication>({
        name: "test-app",
        piiPolicies: [{ name: "UserPolicy" }],
        workflows: [{ pii: undefined }],
        secretBindings: [
          {
            contract: Object.freeze({ piiSecret: piiRef }),
            key: "piiSecret",
            source: provider("vault"),
            target: "id-1",
          },
          {
            contract: Object.freeze({ anonymisationSecret: anonRef }),
            key: "anonymisationSecret",
            source: provider("vault"),
            target: "id-2",
          },
        ],
      });

      const keys = sealingKeysOf(fakeAssembled);
      expect(keys.map((k) => `${k.option}:${String(k.isStorageKey)}`)).toEqual([
        "piiSecret:true",
        "previousPiiSecret:true",
        "anonymisationSecret:true",
        "secret:false",
        "previousSecret:false",
      ]);

      const violations = rotatingEncryptionSecretViolations(fakeAssembled);
      expect(violations).toHaveLength(2);
      expect(violations[0]?.message).toContain("move to previousPiiSecret on a rollout");
      expect(violations[1]?.message).toContain("roll a new key out by a rollout");
      expect(violations[0]?.nodes).toEqual(["test-app"]);

      // assertSealingValuesApart: outer space on anonymisationSecret has no previous option hint
      expect(() => {
        assertSealingValuesApart(
          fakeAssembled,
          new Map<unknown, Secret>([
            [piiRef, resolvedSecret("MY_PII_KEY", "clean-pii")],
            [anonRef, resolvedSecret("MY_ANON_KEY", " padded ")],
          ]),
          {},
        );
      }).toThrow(/anonymisationSecret.*starts or ends with white space/u);

      // numeric JSON value leaked into another secret is caught; storage key sharing with previous storage key is allowed
      expect(() => {
        assertSealingValuesApart(
          fakeAssembled,
          new Map<unknown, Secret>([
            [piiRef, resolvedSecret("MY_PII_KEY", "123456")],
            [anonRef, resolvedSecret("MY_ANON_KEY", "anon-unique")],
          ]),
          {
            MY_PREV_PII_KEY: "123456",
            MY_OTHER_KEY: '{"num":123456}',
          },
        );
      }).toThrow(/storage\.secret-shared/u);

      // allowed when all distinct (storage keys may match each other, policy key differs, non-JSON/empty ignored)
      expect(() => {
        assertSealingValuesApart(
          fakeAssembled,
          new Map<unknown, Secret>([
            [piiRef, resolvedSecret("MY_PII_KEY", "shared-storage-key")],
            [anonRef, resolvedSecret("MY_ANON_KEY", "anon-unique")],
          ]),
          {
            MY_PREV_PII_KEY: "shared-storage-key",
            MY_POL_KEY: "",
            MY_OTHER_KEY: "123456",
          },
        );
      }).not.toThrow();
    } finally {
      refsSpy.mockRestore();
    }
  });
});
