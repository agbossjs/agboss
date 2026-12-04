/**
 * #1467 — the SSH wire format and the SSHSIG blob taken apart: the reader and writer, the key forms, the armor, the
 * ECDSA integers and the places where a signature that is almost right must still be refused. Keys are made for the
 * test and thrown away.
 */
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ECDSA,
  ED25519,
  Reader,
  SK_ED25519,
  applicationOf,
  fieldsOf,
  fingerprintOf,
  lineOfPublicKey,
  nodeKeyOf,
  publicKeyOfBlob,
  publicKeyOfLine,
  publicKeyOfNode,
  sha256,
  uint32,
  wireString,
} from "../../src/trust/ssh-key.js";
import {
  SshsigFailure,
  armorOfBlob,
  blobOfArmor,
  signSshsig,
  signedDataOf,
  verifySshsig,
} from "../../src/trust/sshsig.js";
import { must } from "./support.js";

const NS = "agboss.approval.v1";

describe("the reader and the writer of the wire format", () => {
  it("reads what it was given in order and says when it is done", () => {
    const reader = new Reader(Buffer.from([0, 0, 0, 2, 7, 8, 9]));
    expect(reader.done).toBe(false);
    expect([...reader.string()]).toEqual([7, 8]);
    expect(reader.done).toBe(false);
    expect(reader.byte()).toBe(9);
    expect(reader.done).toBe(true);
  });

  it("reads a number of big-endian bytes and takes exactly what is left, no more", () => {
    const reader = new Reader(Buffer.from([1, 2, 3, 4, 5]));
    expect(reader.uint32()).toBe(0x01020304);
    expect([...reader.take(1)]).toEqual([5]);
    expect(reader.done).toBe(true);
    expect(() => reader.take(1)).toThrow(/^short$/);
    expect(new Reader(Buffer.alloc(0)).done).toBe(true);
  });

  it("refuses a negative or too long take with a RangeError", () => {
    expect(() => new Reader(Buffer.alloc(3)).take(4)).toThrow(RangeError);
    expect(() => new Reader(Buffer.alloc(3)).take(4)).toThrow(/^short$/);
    expect(() => new Reader(Buffer.alloc(3)).take(-1)).toThrow(/^short$/);
    const reader = new Reader(Buffer.alloc(5));
    reader.take(2);
    expect(() => reader.take(4)).toThrow(/^short$/);
    expect([...reader.take(3)]).toEqual([0, 0, 0]);
  });

  it("a string whose length runs past the buffer is refused", () => {
    expect(() => new Reader(Buffer.from([0, 0, 0, 9, 1])).string()).toThrow(/^short$/);
  });

  it("writes a length-prefixed string from a text in UTF-8 and from bytes as they are", () => {
    expect([...wireString("é")]).toEqual([0, 0, 0, 2, 0xc3, 0xa9]);
    expect([...wireString(Buffer.from([1, 2, 3]))]).toEqual([0, 0, 0, 3, 1, 2, 3]);
    expect([...wireString("")]).toEqual([0, 0, 0, 0]);
    expect([...uint32(258)]).toEqual([0, 0, 1, 2]);
  });

  it("a fingerprint is SHA256: and the base64 of the digest with no padding", () => {
    const fingerprint = fingerprintOf(Buffer.from("blob"));
    expect(fingerprint).toBe(`SHA256:${sha256("blob").toString("base64").slice(0, 43)}`);
    expect(fingerprint).toHaveLength(7 + 43);
    expect(fingerprint).not.toContain("=");
  });
});

const raw = (bytes: number, first = 0x11): Buffer =>
  Buffer.concat([Buffer.from([first]), Buffer.alloc(bytes - 1, 2)]);
const blobOf = (type: string, ...fields: (Buffer | string)[]): Buffer =>
  Buffer.concat([wireString(type), ...fields.map((one) => wireString(one))]);
const point = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)]);

describe("reading a public key", () => {
  it("accepts the four key types with the fields each has, and only the sk- types are hardware", () => {
    const SK_ECDSA_NAME = "sk-ecdsa-sha2-nistp256@openssh.com";
    const forms: readonly [string, Buffer, boolean][] = [
      [ED25519, blobOf(ED25519, raw(32)), false],
      [ECDSA, blobOf(ECDSA, "nistp256", point), false],
      [SK_ED25519, blobOf(SK_ED25519, raw(32), "ssh:"), true],
      [SK_ECDSA_NAME, blobOf(SK_ECDSA_NAME, "nistp256", point, "ssh:"), true],
    ];
    for (const [type, blob, hardware] of forms) {
      const key = must(publicKeyOfBlob(blob));
      expect(key).toStrictEqual({ type, blob, fingerprint: fingerprintOf(blob), hardware });
    }
  });

  it("refuses a type it does not know, a key too short for its type, and one with bytes left over", () => {
    expect(publicKeyOfBlob(blobOf("ssh-rsa", raw(32)))).toBeUndefined();
    expect(publicKeyOfBlob(blobOf(ED25519))).toBeUndefined();
    expect(publicKeyOfBlob(Buffer.alloc(0))).toBeUndefined();
    expect(
      publicKeyOfBlob(Buffer.concat([blobOf(ED25519, raw(32)), Buffer.from([0])])),
    ).toBeUndefined();
    expect(
      publicKeyOfBlob(blobOf("sk-ecdsa-sha2-nistp256@openssh.com", "nistp256", point)),
    ).toBeUndefined();
    expect(publicKeyOfBlob(blobOf("constructor", raw(32)))).toBeUndefined();
  });

  it("the fields after the type, and the application of an sk- key, are what the blob holds", () => {
    const ed = must(publicKeyOfBlob(blobOf(ED25519, raw(32))));
    expect(fieldsOf(ed)).toEqual([raw(32)]);
    expect(applicationOf(ed)).toEqual(raw(32));
    const sk = must(
      publicKeyOfBlob(
        blobOf("sk-ecdsa-sha2-nistp256@openssh.com", "nistp256", point, "ssh:custom"),
      ),
    );
    expect(fieldsOf(sk).map((one) => one.toString("latin1")).length).toBe(3);
    expect(applicationOf(sk).toString()).toBe("ssh:custom");
    expect(applicationOf(must(publicKeyOfBlob(blobOf(SK_ED25519, raw(32), "ssh:"))))).toEqual(
      Buffer.from("ssh:"),
    );
  });

  it("an OpenSSH line is the type, the base64 and anything after: separated by any white space, and trimmed", () => {
    const blob = blobOf(ED25519, raw(32));
    const key = must(publicKeyOfBlob(blob));
    const base64 = blob.toString("base64");
    expect(publicKeyOfLine(`ssh-ed25519 ${base64}`)).toEqual(key);
    expect(publicKeyOfLine(`  ssh-ed25519 \t  ${base64}  comment here \n`)).toEqual(key);
    expect(publicKeyOfLine(`ssh-ed25519\t${base64}`)).toEqual(key);
    expect(lineOfPublicKey(key)).toBe(`ssh-ed25519 ${base64}`);
  });

  it("a line with no key, a key of another type than it says, or a type it does not know, is no key", () => {
    const blob = blobOf(ED25519, raw(32));
    expect(publicKeyOfLine("ssh-ed25519")).toBeUndefined();
    expect(publicKeyOfLine("")).toBeUndefined();
    expect(publicKeyOfLine("   ")).toBeUndefined();
    expect(publicKeyOfLine(`ecdsa-sha2-nistp256 ${blob.toString("base64")}`)).toBeUndefined();
    expect(
      publicKeyOfLine(`ssh-rsa ${blobOf("ssh-rsa", raw(32)).toString("base64")}`),
    ).toBeUndefined();
  });
});

describe("the node key of a public key", () => {
  it("an ECDSA point is 65 bytes that begin with 4: another length or another first byte is refused", () => {
    const withPoint = (bytes: Buffer) => must(publicKeyOfBlob(blobOf(ECDSA, "nistp256", bytes)));
    expect(() =>
      nodeKeyOf(withPoint(Buffer.concat([Buffer.from([5]), Buffer.alloc(64, 3)]))),
    ).toThrow(/^point$/);
    expect(() =>
      nodeKeyOf(withPoint(Buffer.concat([Buffer.from([4]), Buffer.alloc(63, 3)]))),
    ).toThrow(/^point$/);
    expect(() =>
      nodeKeyOf(withPoint(Buffer.concat([Buffer.from([5]), Buffer.alloc(63, 3)]))),
    ).toThrow(/^point$/);
    expect(() =>
      nodeKeyOf(withPoint(Buffer.concat([Buffer.from([4]), Buffer.alloc(65, 3)]))),
    ).toThrow(/^point$/);
    expect(() => nodeKeyOf(withPoint(Buffer.alloc(0)))).toThrow(/^point$/);
  });

  it("a key made here reads back as the same key, of each type", () => {
    const ed = generateKeyPairSync("ed25519");
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    for (const pair of [ed, ec]) {
      const key = publicKeyOfNode(pair.publicKey);
      expect(nodeKeyOf(key).export({ format: "jwk" })).toEqual(
        pair.publicKey.export({ format: "jwk" }),
      );
      expect(publicKeyOfLine(lineOfPublicKey(key))).toEqual(key);
    }
  });

  it("the curve name of an ECDSA key is nistp256, and the point is 4 | x | y", () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = publicKeyOfNode(pair.publicKey);
    const [curve, q] = fieldsOf(key);
    expect(curve?.toString()).toBe("nistp256");
    const jwk = pair.publicKey.export({ format: "jwk" });
    expect(q).toEqual(
      Buffer.concat([
        Buffer.from([4]),
        Buffer.from(jwk.x ?? "", "base64url"),
        Buffer.from(jwk.y ?? "", "base64url"),
      ]),
    );
  });
});

/** A blob of an SSHSIG made by hand: any hash, any namespace, any key blob, any signature bytes, any tail. */
function sshsigBlob(options: {
  key: Buffer;
  namespace?: string;
  hash?: string;
  signature: Buffer;
  reserved?: string;
  version?: number;
  magic?: string;
  tail?: Buffer;
}): Buffer {
  return Buffer.concat([
    Buffer.from(options.magic ?? "SSHSIG"),
    uint32(options.version ?? 1),
    wireString(options.key),
    wireString(options.namespace ?? NS),
    wireString(options.reserved ?? ""),
    wireString(options.hash ?? "sha512"),
    wireString(options.signature),
    options.tail ?? Buffer.alloc(0),
  ]);
}

function edSigner() {
  const pair = generateKeyPairSync("ed25519");
  const key = publicKeyOfNode(pair.publicKey);
  const signature = (
    message: string,
    hash: "sha256" | "sha512" = "sha512",
    namespace = NS,
  ): Buffer =>
    Buffer.concat([
      wireString(ED25519),
      wireString(
        nodeSign(null, signedDataOf(namespace, hash, Buffer.from(message)), pair.privateKey),
      ),
    ]);
  return { pair, key, signature };
}

describe("the armor", () => {
  it("an armored blob is read back, white space in the body ignored; no armor is no blob", () => {
    const blob = Buffer.from(
      "hello ssh signature, long enough to need more than one line of base64 text".repeat(3),
    );
    const armored = armorOfBlob(blob);
    expect(blobOfArmor(armored)).toEqual(blob);
    expect(blobOfArmor(armored.replace(/\n/g, "\r\n  \t"))).toEqual(blob);
    expect(blobOfArmor("nope")).toBeUndefined();
    expect(blobOfArmor("")).toBeUndefined();
    expect(blobOfArmor("-----BEGIN SSH SIGNATURE-----\n-----END SSH SIGNATURE-----")).toEqual(
      Buffer.alloc(0),
    );
  });

  it("writes the way ssh-keygen does: the markers, lines of 70 characters, a final line break", () => {
    const blob = Buffer.alloc(100, 1);
    const base64 = blob.toString("base64");
    expect(armorOfBlob(blob)).toBe(
      `-----BEGIN SSH SIGNATURE-----\n${base64.slice(0, 70)}\n${base64.slice(70)}\n-----END SSH SIGNATURE-----\n`,
    );
    expect(armorOfBlob(Buffer.alloc(0))).toBe(
      "-----BEGIN SSH SIGNATURE-----\n\n-----END SSH SIGNATURE-----\n",
    );
  });
});

describe("verifySshsig takes a blob apart", () => {
  const { key, signature } = edSigner();
  const verify = (blob: Buffer, message: string | Buffer = "msg") =>
    verifySshsig(armorOfBlob(blob), message, { namespace: NS });

  it("a blob made by hand verifies with either hash, and a text or bytes message in UTF-8", () => {
    expect(verify(sshsigBlob({ key: key.blob, signature: signature("msg") }))).toMatchObject({
      ok: true,
      userPresent: false,
    });
    expect(
      verify(sshsigBlob({ key: key.blob, signature: signature("msg", "sha256"), hash: "sha256" })),
    ).toMatchObject({
      ok: true,
    });
    expect(verify(sshsigBlob({ key: key.blob, signature: signature("é") }), "é")).toMatchObject({
      ok: true,
    });
    expect(
      verify(sshsigBlob({ key: key.blob, signature: signature("é") }), Buffer.from("é", "utf8")),
    ).toMatchObject({
      ok: true,
    });
  });

  it("another hash than sha256 or sha512 is refused as a hash, even when the rest is right", () => {
    for (const hash of ["sha1", "md5", "", "SHA256", "sha384"])
      expect(verify(sshsigBlob({ key: key.blob, signature: signature("msg"), hash }))).toEqual({
        ok: false,
        reason: SshsigFailure.Hash,
      });
  });

  it("a hash that is not the one the signature was made over fails the signature", () => {
    expect(
      verify(sshsigBlob({ key: key.blob, signature: signature("msg", "sha512"), hash: "sha256" })),
    ).toEqual({
      ok: false,
      reason: SshsigFailure.Signature,
    });
  });

  it("a key of a type this verifier does not accept is the key failure, before the namespace is read", () => {
    const rsa = blobOf("ssh-rsa", raw(32), raw(32));
    expect(verify(sshsigBlob({ key: rsa, signature: signature("msg") }))).toEqual({
      ok: false,
      reason: SshsigFailure.Key,
    });
    expect(
      verify(sshsigBlob({ key: rsa, namespace: "other", signature: signature("msg") })),
    ).toEqual({
      ok: false,
      reason: SshsigFailure.Key,
    });
  });

  it("the wrong magic, the wrong version and bytes after the signature are malformed", () => {
    const good = { key: key.blob, signature: signature("msg") };
    for (const bad of [
      sshsigBlob({ ...good, magic: "SSHSIX" }),
      sshsigBlob({ ...good, version: 2 }),
      sshsigBlob({ ...good, version: 0 }),
      sshsigBlob({ ...good, tail: Buffer.from([0]) }),
      Buffer.from("SSHSIG"),
      Buffer.alloc(0),
    ])
      expect(verify(bad)).toEqual({ ok: false, reason: SshsigFailure.Malformed });
  });

  it("a software key's signature with bytes left after it is malformed, not accepted", () => {
    expect(
      verify(
        sshsigBlob({
          key: key.blob,
          signature: Buffer.concat([signature("msg"), Buffer.from([0])]),
        }),
      ),
    ).toEqual({ ok: false, reason: SshsigFailure.Malformed });
  });

  it("a signature that names another key type than the key's own fails as a signature", () => {
    const wrongType = Buffer.concat([
      wireString("ssh-rsa"),
      signature("msg").subarray(4 + ED25519.length),
    ]);
    expect(verify(sshsigBlob({ key: key.blob, signature: wrongType }))).toEqual({
      ok: false,
      reason: SshsigFailure.Signature,
    });
  });
});

describe("a hardware key's signature, taken apart", () => {
  const pair = generateKeyPairSync("ed25519");
  const rawKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const key = must(publicKeyOfBlob(blobOf(SK_ED25519, rawKey, "ssh:")));
  const wire = (flags: number, tail = Buffer.alloc(0)): Buffer => {
    const data = signedDataOf(NS, "sha512", Buffer.from("msg"));
    const authenticated = Buffer.concat([
      sha256("ssh:"),
      Buffer.from([flags]),
      uint32(5),
      sha256(data),
    ]);
    return sshsigBlob({
      key: key.blob,
      signature: Buffer.concat([
        wireString(SK_ED25519),
        wireString(nodeSign(null, authenticated, pair.privateKey)),
        Buffer.from([flags]),
        uint32(5),
        tail,
      ]),
    });
  };

  it("verifies with the touch, and reports whether there was one", () => {
    expect(
      verifySshsig(armorOfBlob(wire(1)), "msg", { namespace: NS, requireUserPresence: true }),
    ).toMatchObject({
      ok: true,
      userPresent: true,
    });
    expect(verifySshsig(armorOfBlob(wire(0)), "msg", { namespace: NS })).toMatchObject({
      ok: true,
      userPresent: false,
    });
    expect(
      verifySshsig(armorOfBlob(wire(0)), "msg", { namespace: NS, requireUserPresence: false }),
    ).toMatchObject({
      ok: true,
    });
    expect(
      verifySshsig(armorOfBlob(wire(0)), "msg", { namespace: NS, requireUserPresence: true }),
    ).toEqual({
      ok: false,
      reason: SshsigFailure.UserPresence,
    });
    expect(
      verifySshsig(armorOfBlob(wire(0x05)), "msg", { namespace: NS, requireUserPresence: true }),
    ).toMatchObject({
      ok: true,
    });
  });

  it("bytes left after the counter are malformed", () => {
    expect(verifySshsig(armorOfBlob(wire(1, Buffer.from([9]))), "msg", { namespace: NS })).toEqual({
      ok: false,
      reason: SshsigFailure.Malformed,
    });
  });
});

/** Checks one written integer against the rule of the mpint, and notes which of the rare shapes were met. */
function noteMpint(
  mpint: Buffer,
  seen: { leadingZero: boolean; high: boolean; exactly80: boolean },
): void {
  const first = mpint[0] ?? 0;
  if (first === 0) {
    // a zero first byte is there only for a high bit behind it
    expect(mpint.length).toBeGreaterThan(1);
    expect(mpint[1] ?? 0).toBeGreaterThanOrEqual(0x80);
    seen.high = true;
    if (mpint[1] === 0x80) seen.exactly80 = true;
  } else expect(first).toBeLessThan(0x80);
  if (mpint.length < 32) seen.leadingZero = true;
}

describe("ECDSA signatures and their integers", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = publicKeyOfNode(pair.publicKey);

  /** A signature over `message` whose r and s are written as `encode` says. */
  const withIntegers = (
    message: string,
    encode: (half: Buffer) => Buffer,
    tail = Buffer.alloc(0),
  ): Buffer => {
    const data = signedDataOf(NS, "sha512", Buffer.from(message));
    const rs = nodeSign("sha256", data, { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
    return sshsigBlob({
      key: key.blob,
      signature: Buffer.concat([
        wireString(ECDSA),
        wireString(
          Buffer.concat([
            wireString(encode(rs.subarray(0, 32))),
            wireString(encode(rs.subarray(32))),
            tail,
          ]),
        ),
      ]),
    });
  };
  const check = (blob: Buffer) => verifySshsig(armorOfBlob(blob), "msg", { namespace: NS });
  const padded = (extra: number) => (half: Buffer) => Buffer.concat([Buffer.alloc(extra), half]);

  it("an integer with leading zero bytes still reads as the same number", () => {
    expect(check(withIntegers("msg", padded(0)))).toMatchObject({ ok: true });
    expect(check(withIntegers("msg", padded(1)))).toMatchObject({ ok: true });
    expect(check(withIntegers("msg", padded(3)))).toMatchObject({ ok: true });
  });

  it("an integer too long to be one is malformed, and so is anything left after s", () => {
    const body = (half: Buffer) => Buffer.concat([Buffer.from([1]), half]);
    expect(check(withIntegers("msg", body))).toEqual({
      ok: false,
      reason: SshsigFailure.Malformed,
    });
    expect(check(withIntegers("msg", padded(0), Buffer.from([0])))).toEqual({
      ok: false,
      reason: SshsigFailure.Malformed,
    });
  });

  it("a signature of the wrong message fails; one of the right message passes", () => {
    expect(
      verifySshsig(armorOfBlob(withIntegers("other", padded(0))), "msg", { namespace: NS }),
    ).toEqual({
      ok: false,
      reason: SshsigFailure.Signature,
    });
  });

  /** The two integers of the signature `signSshsig` wrote. */
  function integersOf(armored: string): [Buffer, Buffer] {
    const reader = new Reader(must(blobOfArmor(armored)));
    reader.take(6);
    reader.uint32();
    reader.string();
    reader.string();
    reader.string();
    reader.string();
    const signature = new Reader(reader.string());
    signature.string();
    const body = new Reader(signature.string());
    return [body.string(), body.string()];
  }

  it("writes each integer the way SSH writes an mpint: no needless zero in front, a zero in front of a high bit", () => {
    const seen = { leadingZero: false, high: false, exactly80: false };
    for (
      let round = 0;
      round < 60_000 && !(seen.leadingZero && seen.high && seen.exactly80);
      round += 1
    ) {
      const message = `m${String(round)}`;
      const armored = signSshsig(pair.privateKey, key, message, NS);
      expect(verifySshsig(armored, message, { namespace: NS })).toMatchObject({ ok: true });
      for (const mpint of integersOf(armored)) noteMpint(mpint, seen);
    }
    expect(seen).toEqual({ leadingZero: true, high: true, exactly80: true });
  });
});

describe("what signSshsig writes and refuses", () => {
  it("a hardware key cannot sign here and the error says where it does", () => {
    const pair = generateKeyPairSync("ed25519");
    const hardware = must(
      publicKeyOfBlob(
        blobOf(
          SK_ED25519,
          Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url"),
          "ssh:",
        ),
      ),
    );
    expect(() => signSshsig(pair.privateKey, hardware, "m", NS)).toThrow(TypeError);
    expect(() => signSshsig(pair.privateKey, hardware, "m", NS)).toThrow(
      /^signSshsig: a hardware key signs through ssh-keygen$/,
    );
  });

  it("the blob it writes is magic, version 1, key, namespace, an empty reserved field, sha512 and the signature", () => {
    const pair = generateKeyPairSync("ed25519");
    const key = publicKeyOfNode(pair.publicKey);
    const reader = new Reader(must(blobOfArmor(signSshsig(pair.privateKey, key, "m", NS))));
    expect(reader.take(6).toString()).toBe("SSHSIG");
    expect(reader.uint32()).toBe(1);
    expect(reader.string()).toEqual(key.blob);
    expect(reader.string().toString()).toBe(NS);
    expect(reader.string().length).toBe(0);
    expect(reader.string().toString()).toBe("sha512");
    expect(reader.string().length).toBeGreaterThan(0);
    expect(reader.done).toBe(true);
  });

  it("signs a text as its UTF-8 bytes, the same as the bytes themselves", () => {
    const pair = generateKeyPairSync("ed25519");
    const key = publicKeyOfNode(pair.publicKey);
    expect(
      verifySshsig(signSshsig(pair.privateKey, key, "é", NS), Buffer.from("é", "utf8"), {
        namespace: NS,
      }),
    ).toMatchObject({ ok: true });
    expect(
      verifySshsig(signSshsig(pair.privateKey, key, Buffer.from("é", "utf8"), NS), "é", {
        namespace: NS,
      }),
    ).toMatchObject({ ok: true });
  });
});

describe("publicKeyOfNode takes only the key types the verifier accepts", () => {
  it("an RSA key and an ECDSA key of another curve are refused, not turned into a bogus key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    for (const pair of [rsa, p384])
      expect(() => publicKeyOfNode(pair.publicKey)).toThrow(
        /^publicKeyOfNode: an Ed25519 or ECDSA P-256 key$/,
      );
    expect(() => publicKeyOfNode(generateKeyPairSync("x25519").publicKey)).toThrow(TypeError);
  });
});
