/**
 * #1689 AC5, spec answer Q5: the digest of a summarised field is a keyed HMAC, never a plain hash. The key is HKDF-SHA256 of the
 * application's `anonymisationSecret`, else its `piiSecret` (info "agboss-field-summary-v1"), never the raw secret; the input is
 * bound to the tenant. Without either secret a summary has no `hmac`, only `bytes` and `count`. A `sensitive` field is never
 * summarised: its mask, and none of `bytes`, `count` or `hmac`.
 */
import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Float, List, Text } from "../../src/dto/index.js";
import { displayMask, maskedDtoValue } from "../../src/dto/redact.js";
import { fieldsOf, DTO_PROTOTYPE } from "../../src/dto/metadata.js";
import { summarisedForObservers } from "../../src/dto/summary.js";
import { canonicalJsonOf, summaryOf, type SummaryScope } from "../../src/dto/summary-value.js";
import { applicationPiiKeyOf } from "../../src/application/application-pii.js";
import { PiiAction, secret } from "../../src/index.js";
import { PiiKeyPurpose, purposeKeyOf, summaryKeyOf } from "../../src/pii/key-hierarchy.js";
import { piiRuntimeOf } from "../../src/pii/runtime.js";

/** The contexts of an application with none of its own: their fields are none. */
class TenantContext {
  @Text({ prompt: "p", optional: true })
  tenant?: string;
}
class ExecutionContext {
  @Text({ prompt: "p", optional: true })
  run?: string;
}

class Bar {
  @Float({ prompt: "p" })
  v!: number;
}

class Series {
  @List(Bar, { prompt: "p", observability: "summary" })
  bars!: Bar[];
}

class Vault {
  @Text({ prompt: "p", sensitive: PiiAction.mask(), observability: "summary" })
  token!: string;
}

const barsField = (() => {
  const field = fieldsOf(Series).find((one) => one.name === "bars");
  if (field === undefined) throw new Error("bars");
  return field;
})();
const BARS = [{ v: 1 }, { v: 2 }];
const keyOf = (root: string): Buffer => purposeKeyOf(root, PiiKeyPurpose.FieldSummary);
const scope = (tenantId: string, key: Buffer | undefined): SummaryScope => ({ key, tenantId });

describe("Q5: the key of a summary's digest", () => {
  it("is HKDF-SHA256 of the secret under the label agboss-field-summary-v1, and never the raw secret", () => {
    const derived = keyOf("the-secret");

    expect(PiiKeyPurpose.FieldSummary).toBe("agboss-field-summary-v1");
    expect(derived).toHaveLength(32);
    expect(derived.equals(Buffer.from("the-secret"))).toBe(false);
    expect(
      derived.equals(
        Buffer.from(
          hkdfSync(
            "sha256",
            "the-secret",
            "agboss/pii-key-hierarchy",
            "agboss-field-summary-v1",
            32,
          ),
        ),
      ),
    ).toBe(true);
    // another purpose of the same root is another key: a summary's digest is never a token or a seal
    expect(derived.equals(purposeKeyOf("the-secret", PiiKeyPurpose.Pseudonym))).toBe(false);
    expect(keyOf("another-secret").equals(derived)).toBe(false);
  });

  const application = (meta: Record<string, unknown>) =>
    ({
      name: "app",
      storage: { database: { meta } },
      workflows: [],
      piiPolicies: [],
      tenantContext: TenantContext,
      executionContext: ExecutionContext,
    }) as never;
  const env = { PII: "pii-secret", ANON: "anonymisation-secret" };
  const source = { env, fallback: undefined, isInstanceKeyAllowed: true } as never;

  it("the anonymisationSecret takes priority over the piiSecret", () => {
    const both = applicationPiiKeyOf(
      application({ piiSecret: secret("PII"), anonymisationSecret: secret("ANON") }),
      source,
    );
    const piiOnly = applicationPiiKeyOf(application({ piiSecret: secret("PII") }), source);

    expect(both.summaryRoot).toBe("anonymisation-secret");
    expect(piiOnly.summaryRoot).toBe("pii-secret");
    expect(both.key).toBe("pii-secret");
  });

  it("with neither secret there is no summary root; an anonymisationSecret alone is one", () => {
    const none = applicationPiiKeyOf(application({}), source);
    const anonymisationOnly = applicationPiiKeyOf(
      application({ anonymisationSecret: secret("ANON") }),
      source,
    );

    expect(none.isInstanceKey).toBe(true);
    expect(none.summaryRoot).toBeUndefined();
    expect(anonymisationOnly.summaryRoot).toBe("anonymisation-secret");
  });

  it("a named anonymisationSecret whose variable is unset falls back to the piiSecret", () => {
    const fallback = applicationPiiKeyOf(
      application({ piiSecret: secret("PII"), anonymisationSecret: secret("MISSING") }),
      source,
    );

    expect(fallback.summaryRoot).toBe("pii-secret");
  });

  it("the summary key of a root is derived once, and none without a root; the runtime carries what it is given", () => {
    const parts = {
      resolve: () => undefined,
      processEnv: {},
      detectionOf: () => () => Promise.reject(new Error("no model")),
      contexts: { tenantContext: TenantContext, executionContext: ExecutionContext } as never,
      fieldKey: "field-key",
    };

    expect(summaryKeyOf("root-x")).toEqual(keyOf("root-x"));
    expect(summaryKeyOf(undefined)).toBeUndefined();
    expect(piiRuntimeOf(undefined, { ...parts, summaryKey: keyOf("root-x") }).summaryKey).toEqual(
      keyOf("root-x"),
    );
    expect(piiRuntimeOf(undefined, parts).summaryKey).toBeUndefined();
  });
});

describe("Q5: the digest of a summary", () => {
  it("the same value in the same tenant gives an equal hmac, and it is the tenant-bound HMAC of the canonical JSON", () => {
    const key = keyOf("root");

    const one = summaryOf(barsField, BARS, scope("acme", key));
    const two = summaryOf(barsField, structuredClone(BARS), scope("acme", key));

    expect(one.hmac).toBe(two.hmac);
    expect(one.hmac).toBe(
      createHmac("sha256", key)
        .update(`agboss:summary:v1\0acme\0${canonicalJsonOf(BARS)}`)
        .digest("hex"),
    );
    expect(one).not.toHaveProperty("sha256");
  });

  it("the same value in another tenant gives another hmac; another key gives another", () => {
    const key = keyOf("root");

    const acme = summaryOf(barsField, BARS, scope("acme", key)).hmac;
    const globex = summaryOf(barsField, BARS, scope("globex", key)).hmac;

    expect(acme).toMatch(/^[0-9a-f]{64}$/u);
    expect(globex).not.toBe(acme);
    expect(summaryOf(barsField, BARS, scope("acme", keyOf("other"))).hmac).not.toBe(acme);
  });

  it("the order of an object's keys does not change the digest: the JSON is canonical", () => {
    const key = keyOf("root");
    const reordered = [
      { v: 1, w: 2 },
      { w: 2, v: 1 },
    ];

    const [first, second] = reordered.map((bar) => summaryOf(barsField, [bar], scope("acme", key)));

    expect(first?.hmac).toBe(second?.hmac);
    expect(canonicalJsonOf({ b: 1, a: { d: 1, c: [{ y: 1, x: 2 }] } })).toBe(
      '{"a":{"c":[{"x":2,"y":1}],"d":1},"b":1}',
    );
    expect(canonicalJsonOf(undefined)).toBe("null");
  });

  it("without a key there is no hmac, and still bytes and count", () => {
    const summary = summaryOf(barsField, BARS, scope("acme", undefined));

    expect(summary).not.toHaveProperty("hmac");
    expect(summary).not.toHaveProperty("sha256");
    expect(summary).toEqual({
      $summary: "list",
      itemType: "Bar",
      bytes: Buffer.byteLength(canonicalJsonOf(BARS)),
      count: 2,
    });
  });

  it("an observer's copy, a stored record and a log carry the same digest, from the same masked value", () => {
    const key = keyOf("root");
    const hydrated = (): object => {
      Object.defineProperty(Series.prototype, DTO_PROTOTYPE, { value: true, configurable: true });
      return Object.assign(Object.create(Series.prototype) as object, { bars: BARS });
    };

    const stored = maskedDtoValue(
      Series,
      { bars: BARS },
      displayMask,
      undefined,
      scope("acme", key),
    ) as { bars: { hmac: string } };
    const live = summarisedForObservers(hydrated(), scope("acme", key)) as {
      bars: { hmac: string };
    };
    const noKey = summarisedForObservers(hydrated(), scope("acme", undefined)) as { bars: object };

    expect(live.bars.hmac).toBe(stored.bars.hmac);
    expect(noKey.bars).not.toHaveProperty("hmac");
  });
});

describe("Q5: a sensitive field is never summarised", () => {
  it("shows its mask and none of bytes, count, hmac or kind, with a key or without", () => {
    for (const key of [keyOf("root"), undefined]) {
      const stored = maskedDtoValue(
        Vault,
        { token: "s3cret" },
        displayMask,
        undefined,
        scope("acme", key),
      );
      Object.defineProperty(Vault.prototype, DTO_PROTOTYPE, { value: true, configurable: true });
      const live = summarisedForObservers(
        Object.assign(Object.create(Vault.prototype) as object, { token: "s3cret" }),
        scope("acme", key),
      );

      for (const shown of [stored, live]) {
        expect(shown).toEqual({ token: "<token>" });
        const text = JSON.stringify(shown);
        for (const word of ["bytes", "count", "hmac", "$summary", "sha256", "s3cret"])
          expect(text).not.toContain(word);
      }
    }
  });
});
