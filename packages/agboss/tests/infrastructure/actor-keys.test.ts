/**
 * #1471 (#1453 decisions 118 and 122) — the keyring of an anonymisation: one-way deterministic hashes framed as a JSON
 * array with a domain and the tenant, a probe of the previous key during a rotation, a pseudonym that is not the id and
 * cannot be turned into the lookup hash, and the job's seal that only its own job opens.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { PiiKeyPurpose, purposeKeyOf } from "../../src/pii/key-hierarchy.js";

const macOf = (root: string, parts: readonly string[]): string =>
  createHmac("sha256", purposeKeyOf(root, PiiKeyPurpose.ActorAnonymisation))
    .update(JSON.stringify(parts))
    .digest("hex");

describe("#1471: ActorKeyring", () => {
  const ring = new ActorKeyring({ key: "k2", previousKey: "k1" });

  it("the lookup hash is the HMAC of the framed domain, tenant and id, current key first, previous second", () => {
    const [current, previous] = ring.lookupHashesOf("t1", "emp-7");
    expect(current).toBe(macOf("k2", ["actor-lookup", "t1", "emp-7"]));
    expect(previous).toBe(macOf("k1", ["actor-lookup", "t1", "emp-7"]));
    expect(ring.lookupHashesOf("t1", "emp-7")).toStrictEqual([current, previous]);
    expect(new ActorKeyring({ key: "k2" }).lookupHashesOf("t1", "emp-7")).toStrictEqual([current]);
    expect(new ActorKeyring({ key: "k1" }).lookupHashesOf("t1", "emp-7")[0]).toBe(previous);
  });

  it("is tenant-scoped and framed: one id of two tenants, and a colon in a tenant or an id, never collide", () => {
    const of = (tenant: string, id: string): string => ring.lookupHashesOf(tenant, id)[0] ?? "";
    expect(of("t1", "emp-7")).not.toBe(of("t2", "emp-7"));
    expect(of("a", "b:c")).not.toBe(of("a:b", "c"));
    expect(of("a", "bc")).not.toBe(of("ab", "c"));
    expect(ring.pseudonymOf("t1", "emp-7")).not.toBe(ring.pseudonymOf("t2", "emp-7"));
  });

  it("the pseudonym is 'anon:' and 32 hex of its own domain: it names no id and does not give the lookup hash", () => {
    const pseudonym = ring.pseudonymOf("t1", "emp-7");
    expect(pseudonym).toBe(`anon:${macOf("k2", ["actor-pseudonym", "t1", "emp-7"]).slice(0, 32)}`);
    expect(pseudonym).toMatch(/^anon:[0-9a-f]{32}$/);
    expect(pseudonym).not.toContain("emp-7");
    expect(ring.lookupHashesOf("t1", "emp-7")[0]).not.toContain(pseudonym.slice(5));
    expect(ring.pseudonymOf("t1", "emp-8")).not.toBe(pseudonym);
  });

  it("an organisation's pseudonym is 'anon-org:' and 32 hex, of its own domain and the tenant", () => {
    const org = ring.orgPseudonymOf("t1", "acme");
    expect(org).toBe(`anon-org:${macOf("k2", ["actor-org", "t1", "acme"]).slice(0, 32)}`);
    expect(org).not.toBe(ring.orgPseudonymOf("t1", "acme2"));
    expect(org).not.toBe(ring.orgPseudonymOf("t2", "acme"));
  });

  it("seals an id for a job: the same ring opens it, the previous key opens one sealed under it, another job or key does not", () => {
    const sealed = ring.seal("emp-7", "job-1");
    expect(sealed).not.toContain("emp-7");
    expect(ring.unseal(sealed, "job-1")).toBe("emp-7");
    expect(ring.unseal(sealed, "job-2")).toBeUndefined();
    const old = new ActorKeyring({ key: "k1" }).seal("emp-9", "job-3");
    expect(ring.unseal(old, "job-3")).toBe("emp-9");
    expect(new ActorKeyring({ key: "k3" }).unseal(sealed, "job-1")).toBeUndefined();
    expect(ring.unseal("short", "job-1")).toBeUndefined();
    expect(ring.seal("emp-7", "job-1")).not.toBe(sealed);
  });
});
