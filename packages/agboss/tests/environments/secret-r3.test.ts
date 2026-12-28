/**
 * Round-3 mutation tests for environments-secrets (#1619): covers remaining killable survivors in
 * secret-coordinates, secret-rotation, storage-secret-values, secret-fetch, secret-groups,
 * secret-payload, secret-runtime, and secret.from.
 */
import { describe, expect, it, vi } from "vitest";
import type { AssembledApplication } from "../../src/application/assemble.js";
import * as referencedVariables from "../../src/application/referenced-variables.js";
import {
  isOneSecret,
  isVouchedPin,
  withDirectSecrets,
} from "../../src/application/secret-coordinates.js";
import { startedSecrets } from "../../src/application/secret-rotation.js";
import { assertSealingValuesApart } from "../../src/application/storage-secret-values.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { defineEnv } from "../../src/environments/define-env.js";
import { env } from "../../src/environments/env-readers.js";
import type { SecretKeyBinding } from "../../src/environments/overrides.js";
import { leaseOf } from "../../src/environments/secret-fetch.js";
import { groupsOf } from "../../src/environments/secret-groups.js";
import { valueOfPayload } from "../../src/environments/secret-payload.js";
import {
  SecretRotationManager,
  SecretUnavailableError,
  type SecretBinding,
  type SecretSourceProvider,
} from "../../src/environments/secret-runtime.js";
import { secret, type Secret } from "../../src/environments/secret.js";
import { secretInvalidate, secretSettled } from "../../src/environments/secret-verdicts.js";
import { Clock, systemClock } from "../../src/infrastructure/clock.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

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

describe("environments-secrets r3: remaining killable survivors", () => {
  it("secret-coordinates matches identical AWS accounts, vouches driver versionId pins, and handles multi-digit deps index", () => {
    const aws = AwsSecretsManagerProvider({ region: "us-east-1" });
    const k1 = defineEnv({ A: secret("A") });
    const k2 = defineEnv({ B: secret("B") });
    const one: SecretKeyBinding = {
      contract: k1,
      key: "A",
      source: aws,
      target: {
        secretId: "arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf",
        versionId: "v-1",
      },
    };
    const two: SecretKeyBinding = {
      contract: k2,
      key: "B",
      source: aws,
      target: {
        secretId: "arn:aws:secretsmanager:us-east-1:123456789012:secret:db-123456",
        versionId: "v-2",
      },
    };
    expect(isOneSecret(one, two)).toBe(true);
    expect(isVouchedPin(one)).toBe(true);

    const directRef = secret.from(
      customProvider("p", () => Promise.resolve({ value: "v" })),
      "id",
    );
    const added = withDirectSecrets(
      [],
      [{ path: "svc.deps.10.apiKey", reference: directRef }],
      new Set(),
    );
    expect(added[0]?.key).toBe("apiKey");
  });

  it("startedSecrets returns empty early array when given a clock", async () => {
    const clock = new VirtualClock();
    const ref = secret("S_EARLY");
    const contract = defineEnv({ S_EARLY: ref });
    const app = asFixture<AssembledApplication>({
      name: "early-app",
      modules: [],
      envOverrides: [],
      piiPolicies: [],
      workflows: [],
      secretBindings: [
        {
          contract,
          key: "S_EARLY",
          source: customProvider("p", () => Promise.resolve({ value: "v" })),
          target: "id",
        },
      ],
    });
    const refsSpy = vi.spyOn(referencedVariables, "referencesOf").mockReturnValue([]);
    try {
      const started = await startedSecrets(app, {}, clock);
      expect(started.early).toEqual([]);
      await started.rotation?.close();
    } finally {
      refsSpy.mockRestore();
    }
  });

  it("storage-secret-values covers textsIn types, empty/bound process secrets, outer-space tail, module attribution, and unset sealing keys", async () => {
    const piiRef = secret("PII_R3");
    const prevPiiRef = secret("PREV_PII_R3");
    const otherRef = secret("OTHER_R3");
    const boundRef = secret("BOUND_R3");
    const envRef = env("ENV_R3");
    const unsetSealingRef = secret("UNSET_SEAL_R3");
    const provider = customProvider("store", () => Promise.resolve({ value: "v" }));
    const piiContract = defineEnv({ piiSecret: piiRef });
    const prevContract = defineEnv({ previousPiiSecret: prevPiiRef });
    const boundContract = defineEnv({ otherBound: boundRef });

    const app = asFixture<AssembledApplication>({
      name: "sealing-app",
      piiPolicies: [],
      workflows: [],
      secretBindings: [
        { contract: piiContract, key: "piiSecret", source: provider, target: "s1" },
        { contract: prevContract, key: "previousPiiSecret", source: provider, target: "s2" },
        { contract: boundContract, key: "otherBound", source: provider, target: "s3" },
      ],
    });
    const refsSpy = vi.spyOn(referencedVariables, "referencesOf").mockReturnValue([
      { owner: "storage", path: "storage.piiSecret", reference: piiRef },
      { owner: "storage", path: "storage.previousPiiSecret", reference: prevPiiRef },
      { owner: "storage", path: "storage.anonymisationSecret", reference: unsetSealingRef },
      { owner: "svc", path: "svc.other", reference: otherRef },
      { owner: "svc", path: "svc.bound", reference: boundRef },
      { owner: "svc", path: "svc.env", reference: envRef },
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
        otherBound: boundRef,
      };
      for (const [b, s] of held) byRef.set(mapRef[b.key], s);
      await mgr.close();
      return byRef;
    };

    try {
      // 1. previousPiiSecret outer space message has empty rotated clause (no placeholder text)
      const sPrevSpace = await makeSecrets({ previousPiiSecret: " abc " });
      expect(() => {
        assertSealingValuesApart(app, sPrevSpace, {});
      }).toThrow(/to the letter\. Only a key nothing is sealed under yet/u);

      // 2. Boolean JSON field does not match string "true", and texts starts empty (not "Stryker was here")
      const sBool = await makeSecrets({ piiSecret: "true", otherBound: '{"ok":true}' });
      expect(() => {
        assertSealingValuesApart(app, sBool, {});
      }).toThrow(/storage\.secret-shared/u);
      const sNoLeak = await makeSecrets({ piiSecret: "{}", otherBound: "Stryker was here" });
      expect(() => {
        assertSealingValuesApart(app, sNoLeak, {});
      }).not.toThrow();

      // 3. Unescaped JSON string value vs raw string (line 43: typeof parsed === "object" -> true)
      const sJsonString = await makeSecrets({
        piiSecret: "a\nb",
        otherBound: JSON.stringify("a\nb"),
      });
      expect(() => {
        assertSealingValuesApart(app, sJsonString, {});
      }).not.toThrow();

      // 4. Plain VariableReference (env) ignored even when matching sealing key
      const sEnvMatch = await makeSecrets({ piiSecret: "env-val-match" });
      expect(() => {
        assertSealingValuesApart(app, sEnvMatch, { ENV_R3: "env-val-match" });
      }).not.toThrow();

      // 5. Unset process secret does not equal "Stryker was here!"
      const sUnsetPlaceholder = await makeSecrets({ piiSecret: "Stryker was here!" });
      expect(() => {
        assertSealingValuesApart(app, sUnsetPlaceholder, {});
      }).not.toThrow();

      // 6. Empty process secret does not collide with JSON key containing empty field
      const sEmptyField = await makeSecrets({ piiSecret: '{"a":""}' });
      expect(() => {
        assertSealingValuesApart(app, sEmptyField, { OTHER_R3: "" });
      }).not.toThrow();

      // 7. Bound non-sealing variable ignores its processEnv value
      const sBoundEnv = await makeSecrets({ piiSecret: "secret-key-val", otherBound: "different" });
      expect(() => {
        assertSealingValuesApart(app, sBoundEnv, { BOUND_R3: "secret-key-val" });
      }).not.toThrow();

      // 8. Missing secret entry in map is skipped without polluting `given`
      const sMissingInMap = await makeSecrets({ piiSecret: "val-one" });
      expect(() => {
        assertSealingValuesApart(app, sMissingInMap, { OTHER_R3: "val-two" });
      }).not.toThrow();

      // 9. Unset sealing key ignores another secret holding "Stryker was here!"
      expect(() => {
        assertSealingValuesApart(app, new Map(), { OTHER_R3: "Stryker was here!" });
      }).not.toThrow();

      // 10. Violation attaches assembled.name
      let violationErr: unknown;
      try {
        assertSealingValuesApart(app, sEnvMatch, { OTHER_R3: "env-val-match" });
      } catch (e: unknown) {
        violationErr = e;
      }
      expect(violationErr).toMatchObject({
        violations: [expect.objectContaining({ nodes: ["sealing-app"] })],
      });
    } finally {
      refsSpy.mockRestore();
    }
  });

  it("secret-fetch releases timer signal after resolve", async () => {
    let sleepSignal: AbortSignal | undefined;
    class CapturingClock extends Clock {
      override now(): Date {
        return systemClock.now();
      }
      override sleep(_delay: ReturnType<typeof ms>, signal?: AbortSignal): Promise<void> {
        sleepSignal = signal;
        return new Promise(() => undefined);
      }
    }
    const provider = customProvider("p", () => Promise.resolve({ value: "ok" }));
    const b = binding("K", provider, { timeout: seconds(5) });
    const group = groupsOf([b])[0];
    if (group === undefined) throw new Error("expected group");
    await leaseOf(
      group,
      b,
      { clock: new CapturingClock(), fetch: globalThis.fetch },
      new AbortController().signal,
    );
    expect(sleepSignal?.aborted).toBe(true);
  });

  it("secret-groups separates undefined version/versionId from placeholder text", () => {
    const p = customProvider("p", () => Promise.resolve({ value: "v" }));
    expect(
      groupsOf([
        binding("A", p, { version: undefined }),
        binding("B", p, { version: "Stryker was here!" }),
      ]),
    ).toHaveLength(2);
    expect(
      groupsOf([
        binding("A", p, { versionId: undefined }),
        binding("B", p, { versionId: "Stryker was here!" }),
      ]),
    ).toHaveLength(2);
  });

  it("secret-payload rejects primitive JSON strings and ambiguous objects containing an 'undefined' key", () => {
    expect(valueOfPayload(JSON.stringify("x"), "0")).toBeUndefined();
    expect(
      valueOfPayload(JSON.stringify({ undefined: "leak", a: "1", b: "2" }), undefined, "missing"),
    ).toBeUndefined();
  });

  it("secret-runtime handles close during flight, settled on value change, post-close invalidation, partial-cell backoff, and gap reset", async () => {
    // 1. secretSettled resolves once cell.value changes even if follow-up flight is still running
    const clock = new VirtualClock();
    let calls = 0;
    let resolve1: ((v: string) => void) | undefined;
    const provider = customProvider("p", () => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ value: "v1" });
      if (calls === 2) {
        return new Promise((resolve) => {
          resolve1 = (value) => {
            resolve({ value });
          };
        });
      }
      return new Promise(() => undefined);
    });
    const mgr = new SecretRotationManager({ clock, fetch: globalThis.fetch });
    const b = binding("K", provider, { refreshInterval: seconds(10) });
    const held = await mgr.start([b]);
    const s = held.get(b);
    if (s === undefined) throw new Error("expected secret");
    await clock.advance(seconds(10));
    await flushMicrotasks();
    secretInvalidate(s, "v1"); // sets isAgain = true so fetch #3 starts after fetch #2
    const settled = secretSettled(s, "v1");
    resolve1?.("v2");
    await settled;
    expect(s.reveal()).toBe("v2");
    expect(calls).toBe(3);

    // 2. close() after fetch #3 started does not apply late result and does not arm again
    const closeClock = new VirtualClock();
    let closeCalls = 0;
    let resolveLate: ((v: string) => void) | undefined;
    const lateProvider = customProvider("p", () => {
      closeCalls += 1;
      if (closeCalls === 1) return Promise.resolve({ value: "v1" });
      return new Promise((resolve) => {
        resolveLate = (value) => {
          resolve({ value });
        };
      });
    });
    const mgr2 = new SecretRotationManager({ clock: closeClock, fetch: globalThis.fetch });
    const b2 = binding("K2", lateProvider, { refreshInterval: seconds(5) });
    const held2 = await mgr2.start([b2]);
    const s2 = held2.get(b2);
    if (s2 === undefined) throw new Error("expected secret");
    await closeClock.advance(seconds(5));
    await flushMicrotasks();
    secretInvalidate(s2, "v1"); // queues isAgain = true
    let closeResolved = false;
    const closing = mgr2.close().then(() => {
      closeResolved = true;
    });
    await flushMicrotasks();
    expect(closeResolved).toBe(false);
    resolveLate?.("v2-late");
    await closing;
    expect(s2.reveal()).toBe("v1");
    expect(closeCalls).toBe(2); // #refresh did not start fetch #3 after close

    // 3. Invalidating after close does not turn reveal() into SecretUnavailableError
    const clock3 = new VirtualClock();
    const mgr3 = new SecretRotationManager({ clock: clock3, fetch: globalThis.fetch });
    const failOnceProvider = customProvider("p", () => Promise.resolve({ value: "v1" }));
    const b3 = binding("K3", failOnceProvider, { refreshInterval: seconds(5) });
    const held3 = await mgr3.start([b3]);
    const s3 = held3.get(b3);
    if (s3 === undefined) throw new Error("expected secret");
    await mgr3.close();
    secretInvalidate(s3, "v1");
    expect(s3.reveal()).toBe("v1");
    expect(SecretUnavailableError.code).toBe("environment.secret-unavailable");

    // 4. Multi-cell group: invalidating only one cell still doubles invalidateGap when same value returns,
    //    and rotating to a new value resets invalidateGap back to FIRST_BACKOFF (1s)
    const clock4 = new VirtualClock();
    let payload = JSON.stringify({ a: "v1", b: "b1" });
    let fetches4 = 0;
    const multiProvider = customProvider("p", () => {
      fetches4 += 1;
      return Promise.resolve({ value: payload });
    });
    const mgr4 = new SecretRotationManager({ clock: clock4, fetch: globalThis.fetch });
    const ba = binding("A", multiProvider, { jsonKey: "a", refreshInterval: seconds(60) });
    const bb = binding("B", multiProvider, { jsonKey: "b", refreshInterval: seconds(60) });
    const held4 = await mgr4.start([ba, bb]);
    const sa = held4.get(ba);
    if (sa === undefined) throw new Error("expected secret A");
    secretInvalidate(sa, "v1"); // fetch 2 (same -> gap becomes 2s)
    await flushMicrotasks();
    expect(fetches4).toBe(2);
    await clock4.advance(ms(1500)); // < 2000ms: throttled if gap doubled
    secretInvalidate(sa, "v1");
    await flushMicrotasks();
    expect(fetches4).toBe(2);
    await clock4.advance(ms(600)); // total 2100ms >= 2000ms: fires fetch 3, returns NEW value
    payload = JSON.stringify({ a: "v2", b: "b1" });
    secretInvalidate(sa, "v1");
    await flushMicrotasks();
    expect(fetches4).toBe(3);
    expect(sa.reveal()).toBe("v2");
    // Gap must have reset to 1000ms (not 4000ms)
    await clock4.advance(ms(1100));
    secretInvalidate(sa, "v2");
    await flushMicrotasks();
    expect(fetches4).toBe(4);
    await mgr4.close();
  });

  it("secret.from rejects non-object primitive source with invalidValueError", () => {
    let err: unknown;
    try {
      secret.from("not-an-object" as never, "id");
    } catch (e: unknown) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("secret.from: source must be a SecretDriver");
  });
});
