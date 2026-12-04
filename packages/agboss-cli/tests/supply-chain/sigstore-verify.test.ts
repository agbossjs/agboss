/**
 * #1485 — what the verified certificate says of the build, read from its extensions (Fulcio's OIDs, DER UTF8Strings),
 * never from the statement. A name given twice, or in another encoding, is a name that is not there.
 */
import { describe, expect, it } from "vitest";
import {
  certificateFactsOf,
  derText,
  verifyBundle,
} from "../../src/supply-chain/sigstore-verify.js";
import { recorded, slsaBundle, trustedRoot } from "./recorded.js";

const der = (text: string): Uint8Array => {
  const body = Buffer.from(text);
  return Buffer.concat([Buffer.from([0x0c, body.length]), body]);
};
const oid = (arc: number, value: Uint8Array) => ({
  oid: { id: [1, 3, 6, 1, 4, 1, 57264, 1, arc] },
  value,
});

describe("a DER UTF8String", () => {
  it("is read in its short and its long length form", () => {
    expect(derText(der("github-hosted"))).toBe("github-hosted");
    const long = "x".repeat(200);
    expect(derText(Buffer.concat([Buffer.from([0x0c, 0x81, 200]), Buffer.from(long)]))).toBe(long);
    expect(
      derText(Buffer.concat([Buffer.from([0x0c, 0x82, 0x01, 0x00]), Buffer.from("y".repeat(256))])),
    ).toBe("y".repeat(256));
  });

  it("is nothing when it is another tag, short, longer than its length, or cut", () => {
    expect(derText(Buffer.from([0x04, 1, 0x61]))).toBeUndefined();
    expect(derText(Buffer.from([0x0c]))).toBeUndefined();
    expect(derText(Buffer.from([0x0c, 3, 0x61]))).toBeUndefined();
    expect(derText(Buffer.from([0x0c, 1, 0x61, 0x62]))).toBeUndefined();
    expect(derText(Buffer.from([0x0c, 0x83, 0, 0, 1, 0x61]))).toBeUndefined();
  });
});

describe("the facts of a certificate", () => {
  it("are the runner, the trigger, the repository, the commit and the ref, by their OIDs", () => {
    const facts = certificateFactsOf([
      oid(11, der("github-hosted")),
      oid(20, der("push")),
      oid(12, der("https://github.com/o/r")),
      oid(13, der("a".repeat(40))),
      oid(14, der("refs/tags/v1.0.0")),
    ]);
    expect(facts).toEqual({
      runner: "github-hosted",
      trigger: "push",
      repository: "https://github.com/o/r",
      digest: "a".repeat(40),
      ref: "refs/tags/v1.0.0",
    });
  });

  it("are missing where the certificate lacks them, gives them twice, or encodes them otherwise", () => {
    expect(certificateFactsOf(undefined)).toEqual({
      runner: undefined,
      trigger: undefined,
      repository: undefined,
      digest: undefined,
      ref: undefined,
    });
    const twice = certificateFactsOf([oid(11, der("github-hosted")), oid(11, der("self-hosted"))]);
    expect(twice.runner).toBeUndefined();
    expect(certificateFactsOf([oid(11, Buffer.from("github-hosted"))]).runner).toBeUndefined();
    const other = { oid: { id: [1, 3, 6, 1, 4, 1, 99999, 1, 11] }, value: der("github-hosted") };
    expect(certificateFactsOf([other]).runner).toBeUndefined();
  });

  it("of a real release are read from its verified certificate", () => {
    const one = recorded.packages["@agboss/core"];
    if (one === undefined) throw new Error("no recording");
    expect(verifyBundle(slsaBundle(one.attestations), trustedRoot()).certificate).toEqual({
      runner: "github-hosted",
      trigger: "push",
      repository: "https://github.com/agbossjs/agboss",
      digest: "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe",
      ref: "refs/tags/v0.1.1",
    });
  });
});
