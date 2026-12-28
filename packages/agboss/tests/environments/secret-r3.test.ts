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

      // 2. Numeric JSON value in exponential notation (1e5 -> "100000") matches without substring overlap,
      //    while nested objects never stringify to "[object Object]"
      const sNumExp = await makeSecrets({ piiSecret: '{"n":1e5}', otherBound: "100000" });
      expect(() => {
        assertSealingValuesApart(app, sNumExp, {});
      }).toThrow(/storage\.secret-shared/u);
      const sNestedObj = await makeSecrets({
        piiSecret: '{"nested":{"a":1}}',
        otherBound: "[object Object]",
      });
      expect(() => {
        assertSealingValuesApart(app, sNestedObj, {});
      }).not.toThrow();
      const sNoLeak = await makeSecrets({ piiSecret: "{}", otherBound: "Stryker was here" });
      expect(() => {
        assertSealingValuesApart(app, sNoLeak, {});
      }).not.toThrow();

      // 2b. idempotencySecret and policy secret outer-space messages name their previous* options
      const idempRef = secret("IDEMP_R3");
      const policyRef = secret("POLICY_R3");
      const idempContract = defineEnv({ idempotencySecret: idempRef });
      const policyContract = defineEnv({ secret: policyRef });
      const idempApp = asFixture<AssembledApplication>({
        name: "idemp-app",
        piiPolicies: [],
        workflows: [],
        secretBindings: [
          { contract: idempContract, key: "idempotencySecret", source: provider, target: "i1" },
        ],
      });
      const policyApp = asFixture<AssembledApplication>({
        name: "policy-app",
        piiPolicies: [{ name: "UserPii" }],
        workflows: [],
        secretBindings: [
          { contract: policyContract, key: "secret", source: provider, target: "p1" },
        ],
      });
      const idempClock = new VirtualClock();
      const idempMgr = new SecretRotationManager({ clock: idempClock, fetch: globalThis.fetch });
      const idempB = binding(
        "idempotencySecret",
        customProvider("p", () => Promise.resolve({ value: " xy " })),
        { secretId: "i1", isSealing: true },
      );
      const idempHeld = await idempMgr.start([idempB]);
      const idempSecret = idempHeld.get(idempB);
      await idempMgr.close();
      const origRefs = refsSpy.getMockImplementation();
      refsSpy.mockReturnValue([
        { owner: "storage", path: "storage.idempotencySecret", reference: idempRef },
      ]);
      expect(() => {
        assertSealingValuesApart(
          idempApp,
          new Map(idempSecret === undefined ? [] : [[idempRef, idempSecret]]),
          {},
        );
      }).toThrow(/previousIdempotencySecret/u);

      const polClock = new VirtualClock();
      const polMgr = new SecretRotationManager({ clock: polClock, fetch: globalThis.fetch });
      const polB = binding(
        "secret",
        customProvider("p", () => Promise.resolve({ value: " xy " })),
        { secretId: "p1", isSealing: true },
      );
      const polHeld = await polMgr.start([polB]);
      const polSecret = polHeld.get(polB);
      await polMgr.close();
      refsSpy.mockReturnValue([{ owner: "UserPii", path: "UserPii.secret", reference: policyRef }]);
      expect(() => {
        assertSealingValuesApart(
          policyApp,
          new Map(polSecret === undefined ? [] : [[policyRef, polSecret]]),
          {},
        );
      }).toThrow(/previousSecret/u);
      if (origRefs !== undefined) refsSpy.mockImplementation(origRefs);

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

      // 9. Unset sealing key ignores another bound secret holding "Stryker was here!"
      const sOtherPlaceholder = await makeSecrets({ otherBound: "Stryker was here!" });
      expect(() => {
        assertSealingValuesApart(app, sOtherPlaceholder, {});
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

    // 2. close() right as an in-flight refresh resolves skips take() and does not arm again
    const closeClock = new VirtualClock();
    const sleepSpy = vi.spyOn(closeClock, "sleep");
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
    const sleepsBeforeClose = sleepSpy.mock.calls.length;
    secretInvalidate(s2, "v1"); // queues isAgain = true
    resolveLate?.("v2-late");
    await mgr2.close();
    expect(s2.reveal()).toBe("v1");
    expect(closeCalls).toBe(2); // #refresh did not start fetch #3 after close
    expect(sleepSpy.mock.calls.length).toBe(sleepsBeforeClose);

    // 3. Invalidating after close returns immediately without consulting clock or turning reveal() into SecretUnavailableError
    const clock3 = new VirtualClock();
    const monoSpy3 = vi.spyOn(clock3, "monotonicNow");
    const mgr3 = new SecretRotationManager({ clock: clock3, fetch: globalThis.fetch });
    const failOnceProvider = customProvider("p", () => Promise.resolve({ value: "v1" }));
    const b3 = binding("K3", failOnceProvider, { refreshInterval: seconds(5) });
    const held3 = await mgr3.start([b3]);
    const s3 = held3.get(b3);
    if (s3 === undefined) throw new Error("expected secret");
    await mgr3.close();
    monoSpy3.mockClear();
    secretInvalidate(s3, "v1");
    expect(monoSpy3).not.toHaveBeenCalled();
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

  it("secret-runtime close() waits for an in-flight refresh, ignores a lease resolved just before abort, and does not re-arm", async () => {
    // 1. close() waits for group.flight to finish before resolving (kills #groups.push, map arrow, and ?? -> &&)
    const waitClock = new VirtualClock();
    let waitCalls = 0;
    const waitProvider = customProvider("p", () => {
      waitCalls += 1;
      if (waitCalls === 1) return Promise.resolve({ value: "v1" });
      return new Promise(() => undefined);
    });
    const waitMgr = new SecretRotationManager({ clock: waitClock, fetch: globalThis.fetch });
    const waitB = binding("KW", waitProvider, {
      refreshInterval: seconds(5),
      timeout: seconds(60),
    });
    const waitHeld = await waitMgr.start([waitB]);
    const waitS = waitHeld.get(waitB);
    if (waitS === undefined) throw new Error("expected secret");
    await waitClock.advance(seconds(5));
    await flushMicrotasks();
    expect(waitCalls).toBe(2);
    const order: string[] = [];
    const settledP = secretSettled(waitS, "v1").then(() => {
      order.push("settled");
    });
    const closeP = waitMgr.close().then(() => {
      order.push("closed");
    });
    await Promise.all([settledP, closeP]);
    expect(order).toEqual(["settled", "closed"]);
    expect(waitS.reveal()).toBe("v1");

    // 2. close() after untilAborted resolved skips take() on line 243 (kills cond & NoCoverage bool)
    const takeClock = new VirtualClock();
    let takeCalls = 0;
    let resolveTake: (() => void) | undefined;
    const takeProvider = customProvider("p", () => {
      takeCalls += 1;
      if (takeCalls === 1) return Promise.resolve({ value: "v1" });
      return new Promise((resolve) => {
        resolveTake = () => {
          resolve({ value: "v2-after-abort" });
        };
      });
    });
    const takeMgr = new SecretRotationManager({ clock: takeClock, fetch: globalThis.fetch });
    const takeB = binding("KT", takeProvider, { refreshInterval: seconds(5) });
    const takeHeld = await takeMgr.start([takeB]);
    const takeS = takeHeld.get(takeB);
    if (takeS === undefined) throw new Error("expected secret");
    await takeClock.advance(seconds(5));
    await flushMicrotasks();
    resolveTake?.();
    await Promise.resolve(); // let untilAborted's asked.then(resolve) settle before abort()
    await takeMgr.close();
    expect(takeS.reveal()).toBe("v1");

    // 3. close() during refresh (without secretInvalidate) does not call #arm/sleep (kills line 250)
    const armClock = new VirtualClock();
    const armSleepSpy = vi.spyOn(armClock, "sleep");
    let armCalls = 0;
    const armProvider = customProvider("p", () => {
      armCalls += 1;
      if (armCalls === 1) return Promise.resolve({ value: "v1" });
      return new Promise(() => undefined);
    });
    const armMgr = new SecretRotationManager({ clock: armClock, fetch: globalThis.fetch });
    const armB = binding("KA", armProvider, { refreshInterval: seconds(5) });
    await armMgr.start([armB]);
    await armClock.advance(seconds(5));
    await flushMicrotasks();
    const sleepsBefore = armSleepSpy.mock.calls.length;
    await armMgr.close();
    expect(armSleepSpy.mock.calls.length).toBe(sleepsBefore);
  });
});
