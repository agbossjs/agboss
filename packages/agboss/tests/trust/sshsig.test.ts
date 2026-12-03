/**
 * #1467 — SSH signatures in pure `node:crypto`: Ed25519, ECDSA P-256 and the FIDO2 `sk-` forms with their
 * user-presence bit; domain separation by namespace; and signatures OpenSSH itself makes (made here with a
 * key generated for the test and thrown away — never a real key).
 */
import { generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../helpers/process.js";
import { must } from "./support.js";
import {
  lineOfPublicKey,
  publicKeyOfLine,
  publicKeyOfNode,
  sha256,
  uint32,
  wireString as string,
  type SshPublicKey,
} from "../../src/trust/ssh-key.js";
import {
  SshsigFailure,
  armorOfBlob,
  blobOfArmor,
  signSshsig,
  signedDataOf,
  verifySshsig,
} from "../../src/trust/sshsig.js";

const NS = "agboss.approval.v1";

const ed25519 = () => {
  const pair = generateKeyPairSync("ed25519");
  return { privateKey: pair.privateKey, publicKey: publicKeyOfNode(pair.publicKey) };
};

/** A FIDO2 authenticator, simulated: it signs sha256(application) | flags | counter | sha256(SSHSIG data). */
function skSignature(
  privateKey: KeyObject,
  rawKey: Buffer,
  message: string,
  options: { flags: number; counter?: number; application?: string; namespace?: string },
): { armored: string; key: SshPublicKey } {
  const application = options.application ?? "ssh:";
  const blob = Buffer.concat([
    string("sk-ssh-ed25519@openssh.com"),
    string(rawKey),
    string(application),
  ]);
  const key = must(publicKeyOfLine(`sk-ssh-ed25519@openssh.com ${blob.toString("base64")}`));
  const data = signedDataOf(options.namespace ?? NS, "sha512", Buffer.from(message));
  const counter = options.counter ?? 7;
  const authenticated = Buffer.concat([
    sha256(application),
    Buffer.from([options.flags]),
    uint32(counter),
    sha256(data),
  ]);
  const signature = Buffer.concat([
    string("sk-ssh-ed25519@openssh.com"),
    string(nodeSign(null, authenticated, privateKey)),
    Buffer.from([options.flags]),
    uint32(counter),
  ]);
  const wire = Buffer.concat([
    Buffer.from("SSHSIG"),
    uint32(1),
    string(blob),
    string(options.namespace ?? NS),
    string(""),
    string("sha512"),
    string(signature),
  ]);
  return { armored: armorOfBlob(wire), key };
}

describe("verification of SSH signatures", () => {
  it("an Ed25519 signature verifies; another message, another namespace and another key do not", () => {
    const { privateKey, publicKey } = ed25519();
    const signed = signSshsig(privateKey, publicKey, "payload", NS);
    expect(verifySshsig(signed, "payload", { namespace: NS })).toMatchObject({ ok: true });
    expect(verifySshsig(signed, "payload!", { namespace: NS })).toEqual({
      ok: false,
      reason: SshsigFailure.Signature,
    });
    expect(verifySshsig(signed, "payload", { namespace: "agboss.signers.v1" })).toEqual({
      ok: false,
      reason: SshsigFailure.Namespace,
    });
    // a blob whose key is swapped for another key's fails the signature
    const other = ed25519().publicKey;
    const swapped = Buffer.from(must(blobOfArmor(signed)));
    const at = swapped.indexOf(publicKey.blob);
    other.blob.copy(swapped, at);
    expect(verifySshsig(armorOfBlob(swapped), "payload", { namespace: NS })).toEqual({
      ok: false,
      reason: SshsigFailure.Signature,
    });
  });

  it("an ECDSA P-256 signature verifies", () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicKey = publicKeyOfNode(pair.publicKey);
    expect(publicKey.type).toBe("ecdsa-sha2-nistp256");
    for (let round = 0; round < 20; round += 1) {
      const signed = signSshsig(pair.privateKey, publicKey, `m${String(round)}`, NS);
      expect(verifySshsig(signed, `m${String(round)}`, { namespace: NS })).toMatchObject({
        ok: true,
      });
    }
  });

  it("garbage is malformed, never a throw", () => {
    for (const bad of [
      "",
      "nope",
      "-----BEGIN SSH SIGNATURE-----\n!!!\n-----END SSH SIGNATURE-----\n",
    ])
      expect(verifySshsig(bad, "x", { namespace: NS })).toMatchObject({ ok: false });
    const { privateKey, publicKey } = ed25519();
    const blob = must(blobOfArmor(signSshsig(privateKey, publicKey, "x", NS)));
    for (let cut = 1; cut < blob.length; cut += 7)
      expect(verifySshsig(armorOfBlob(blob.subarray(0, cut)), "x", { namespace: NS }).ok).toBe(
        false,
      );
  });

  it("a hardware key: the touch is asserted when the policy asks, and a no-touch key is refused", () => {
    const pair = generateKeyPairSync("ed25519");
    const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const touched = skSignature(pair.privateKey, raw, "payload", { flags: 0x01 });
    const untouched = skSignature(pair.privateKey, raw, "payload", { flags: 0x00 });
    expect(touched.key.hardware).toBe(true);
    expect(
      verifySshsig(touched.armored, "payload", { namespace: NS, requireUserPresence: true }),
    ).toMatchObject({
      ok: true,
      userPresent: true,
    });
    expect(verifySshsig(untouched.armored, "payload", { namespace: NS })).toMatchObject({
      ok: true,
      userPresent: false,
    });
    expect(
      verifySshsig(untouched.armored, "payload", { namespace: NS, requireUserPresence: true }),
    ).toEqual({
      ok: false,
      reason: SshsigFailure.UserPresence,
    });
    // flipping the flag after the fact breaks the authenticator's signature
    const forged = Buffer.from(must(blobOfArmor(touched.armored)));
    const flagsAt = forged.length - 5;
    forged[flagsAt] = 0x01 ^ (forged[flagsAt] ?? 0);
    expect(verifySshsig(armorOfBlob(forged), "payload", { namespace: NS })).toMatchObject({
      ok: false,
    });
    // a software key is no hardware key: a touch policy refuses it by its own rule, not here
    const software = ed25519();
    expect(
      verifySshsig(signSshsig(software.privateKey, software.publicKey, "p", NS), "p", {
        namespace: NS,
        requireUserPresence: true,
      }),
    ).toMatchObject({ ok: true, userPresent: false });
  });

  it("reads and writes an OpenSSH public key line", () => {
    const { publicKey } = ed25519();
    const line = lineOfPublicKey(publicKey);
    expect(publicKeyOfLine(`${line} someone@host`)?.fingerprint).toBe(publicKey.fingerprint);
    expect(publicKeyOfLine("ssh-rsa AAAAB3NzaC1yc2E")).toBeUndefined();
    expect(publicKeyOfLine("ssh-ed25519 AAAA")).toBeUndefined();
  });
});

const hasOpenSsh = await runProcess("ssh-keygen", ["-?"]).then(
  () => true,
  () => false,
);

describe.skipIf(!hasOpenSsh)(
  "signatures OpenSSH itself makes (a key generated for the test)",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-sshsig-"));
    const cases: readonly [string, readonly string[]][] = [
      ["ed25519", ["-t", "ed25519"]],
      ["ecdsa", ["-t", "ecdsa", "-b", "256"]],
    ];
    it.each(cases)("%s", async (name, args) => {
      const key = join(dir, `key-${name}`);
      await runProcess("ssh-keygen", [...args, "-N", "", "-q", "-f", key, "-C", "test"]);
      const message = "the canonical payload\nwith two lines";
      const file = join(dir, `msg-${name}`);
      writeFileSync(file, message);
      await runProcess("ssh-keygen", ["-Y", "sign", "-f", key, "-n", NS, file]);
      const armored = readFileSync(`${file}.sig`, "utf8");
      const result = verifySshsig(armored, message, { namespace: NS });
      expect(result).toMatchObject({ ok: true });
      // OpenSSH agrees on the fingerprint of the key we read from its signature
      const printed = await runProcess("ssh-keygen", ["-l", "-f", `${key}.pub`]);
      expect(printed.stdout).toContain((result as { key: SshPublicKey }).key.fingerprint);
      expect(verifySshsig(armored, `${message}x`, { namespace: NS }).ok).toBe(false);
      rmSync(`${file}.sig`);
    });
  },
);
