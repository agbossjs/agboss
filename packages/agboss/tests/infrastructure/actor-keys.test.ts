/**
 * #1471 (#1453 decisions 118 and 122) — the keyring of an anonymisation: one-way deterministic hashes framed as a JSON
 * array with a domain and the tenant, a probe of the previous key during a rotation, a pseudonym that is not the id and
 * cannot be turned into the lookup hash, and the job's seal that only its own job opens.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ActorKeyring, auditActorOf } from "../../src/infrastructure/actor-keys.js";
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
    expect(ring.unseal(Buffer.alloc(27).toString("base64"), "job-1")).toBeUndefined();
    expect(ring.unseal("", "job-1")).toBeUndefined();
    const tampered = Buffer.from(ring.seal("emp-7", "job-1"), "base64");
    tampered[13] = (tampered[13] ?? 0) ^ 1;
    expect(ring.unseal(tampered.toString("base64"), "job-1")).toBeUndefined();
    // an id of no characters and one of no ASCII are sealed and opened whole
    expect(ring.unseal(ring.seal("", "job-1"), "job-1")).toBe("");
    expect(ring.unseal(ring.seal("сотрудник-7", "job-1"), "job-1")).toBe("сотрудник-7");
    expect(ring.seal("emp-7", "job-1")).not.toBe(sealed);
  });

  it("seals the shortest id there is, and only a seal as long as an iv and a tag is read", () => {
    const empty = ring.seal("", "job-1");
    expect(Buffer.from(empty, "base64")).toHaveLength(28);
    expect(ring.unseal(empty, "job-1")).toBe("");
    expect(ring.unseal(Buffer.alloc(27).toString("base64"), "job-1")).toBeUndefined();
    expect(ring.unseal(Buffer.alloc(28).toString("base64"), "job-1")).toBeUndefined();
    expect(
      new ActorKeyring({ key: "k2" }).unseal(new ActorKeyring({ key: "k1" }).seal("a", "j"), "j"),
    ).toBeUndefined();
  });

  it("a key check is the HMAC of its own domain, one per root held (current first), the same for every tenant and actor", () => {
    expect(ring.keyChecks()).toStrictEqual([
      macOf("k2", ["actor-key-check", "", ""]),
      macOf("k1", ["actor-key-check", "", ""]),
    ]);
    expect(new ActorKeyring({ key: "k2" }).keyChecks()).toStrictEqual([ring.keyChecks()[0]]);
    expect(ring.keyChecks().join()).not.toContain("k2");
  });

  it("a rewrite is made under every root: one lookup hash each, the same pseudonym and flag, every key check", () => {
    const given = { pseudonym: ring.pseudonymOf("t1", "emp-7"), anonymiseOrgId: true };
    const [first, second] = ring.rewritesOf("t1", "emp-7", given);
    expect([first.lookupHash, second?.lookupHash]).toStrictEqual(
      ring.lookupHashesOf("t1", "emp-7"),
    );
    for (const rewrite of [first, second])
      expect(rewrite).toMatchObject({ ...given, keyChecks: ring.keyChecks() });
    expect(ring.rewritesOf("t1", "emp-7", given)).toHaveLength(2);
    expect(new ActorKeyring({ key: "k2" }).rewritesOf("t1", "emp-7", given)).toHaveLength(1);
    // a whole record given in place of the two facts does not put its hash or its checks over each root's own
    const whole = { ...given, lookupHash: "other", keyChecks: ["other"] };
    expect(
      ring.rewritesOf("t1", "emp-7", whole).map((rewrite) => rewrite.lookupHash),
    ).toStrictEqual(ring.lookupHashesOf("t1", "emp-7"));
    expect(ring.rewritesOf("t1", "emp-7", whole)[0].keyChecks).toStrictEqual(ring.keyChecks());
  });
});

describe("#1621, #1843: who acted, as an audit row names them", () => {
  const ring = new ActorKeyring({ key: "k2", previousKey: "k1" });

  it("the tenant's pseudonyms an anonymisation gives, never the ids", () => {
    const named = auditActorOf(ring, "t1", { id: "emp-7", orgId: "acme" });

    expect(named).toStrictEqual({
      id: ring.pseudonymOf("t1", "emp-7"),
      orgId: ring.orgPseudonymOf("t1", "acme"),
    });
    expect(JSON.stringify(named)).not.toMatch(/emp-7|acme/);
    expect(auditActorOf(ring, "t2", { id: "emp-7", orgId: "acme" })).not.toStrictEqual(named);
  });

  it("an actor without an organisation: no orgId", () => {
    expect(auditActorOf(ring, "t1", { id: "emp-7" })).toStrictEqual({
      id: ring.pseudonymOf("t1", "emp-7"),
    });
  });

  it("no key, or nobody named: nobody", () => {
    expect(auditActorOf(undefined, "t1", { id: "emp-7", orgId: "acme" })).toBeUndefined();
    expect(auditActorOf(ring, "t1", undefined)).toBeUndefined();
  });
});
