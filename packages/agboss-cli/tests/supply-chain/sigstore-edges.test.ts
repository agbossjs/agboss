/**
 * #1485 — what the Sigstore half says when it rejects: the library's own code, never its message or a text of the
 * bundle; what it asks the verifier for (GitHub's issuer only); and what it does with a verifier that vouches for
 * no identity. A bundle that is not a DSSE one, of another payload type or whose statement is no JSON is refused
 * before any signature is looked at.
 */
import { Verifier } from "@sigstore/verify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BundleRejected,
  certificateFactsOf as certificateFacts,
  codeOf,
  derText,
  GITHUB_ISSUER,
  verifyBundle,
} from "../../src/supply-chain/sigstore-verify.js";
import { copyOf, recorded, slsaBundle, trustedRoot, withStatement } from "./recorded.js";

const core = recorded.packages["@agboss/core"];
if (core === undefined) throw new Error("no recording");
const genuine = (): Record<string, unknown> => slsaBundle(core.attestations);

const reasonOf = (bundle: unknown): string => {
  try {
    verifyBundle(bundle, trustedRoot());
  } catch (error) {
    if (error instanceof BundleRejected) return error.reasonCode;
    throw error;
  }
  throw new Error("expected a rejection");
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a DER UTF8String at its edges", () => {
  it("an empty one is an empty text; the indefinite length is none", () => {
    expect(derText(Buffer.from([0x0c, 0x00]))).toBe("");
    expect(derText(Buffer.from([0x0c, 0x80]))).toBeUndefined();
    expect(
      derText(Buffer.concat([Buffer.from([0x0c, 0x80]), Buffer.alloc(128, 0x61)])),
    ).toBeUndefined();
    expect(derText(Buffer.concat([Buffer.from([0x0c, 0x7f]), Buffer.alloc(127, 0x61)]))).toBe(
      "a".repeat(127),
    );
  });
});

describe("the rejection of a bundle", () => {
  it("is named, and says only its code", () => {
    const error = new BundleRejected("SIGNATURE_ERROR");
    expect(error.name).toBe("BundleRejected");
    expect(error.message).toBe("the bundle is rejected (SIGNATURE_ERROR)");
    expect(error.reasonCode).toBe("SIGNATURE_ERROR");
  });

  it.each([
    [{ code: "SIGNATURE_ERROR" }, "SIGNATURE_ERROR"],
    [{ code: "ABC" }, "ABC"],
    [{ code: "A".repeat(40) }, "A".repeat(40)],
    [{ code: "AB" }, "BUNDLE_INVALID"],
    [{ code: "A".repeat(41) }, "BUNDLE_INVALID"],
    [{ code: "abc" }, "BUNDLE_INVALID"],
    [{ code: "xxABC" }, "BUNDLE_INVALID"],
    [{ code: "ABCxx" }, "BUNDLE_INVALID"],
    [{ code: "AB1" }, "BUNDLE_INVALID"],
    [{ code: 5 }, "BUNDLE_INVALID"],
    [{ code: ["SIGNATURE_ERROR"] }, "BUNDLE_INVALID"],
    [{}, "BUNDLE_INVALID"],
    [null, "BUNDLE_INVALID"],
    [undefined, "BUNDLE_INVALID"],
    ["SIGNATURE_ERROR", "BUNDLE_INVALID"],
    [new Error("boom"), "BUNDLE_INVALID"],
  ])("the library's error %j is code %s", (error, code) => {
    expect(codeOf(error)).toBe(code);
  });

  it("a bundle with no DSSE envelope is refused as such", () => {
    const bundle = copyOf(genuine());
    delete bundle.dsseEnvelope;
    bundle.messageSignature = {
      messageDigest: { algorithm: "SHA2_256", digest: "AA==" },
      signature: "AA==",
    };
    expect(reasonOf(bundle)).toBe("NOT_A_DSSE_BUNDLE");
  });

  it("a payload that is not an in-toto statement is refused by its type", () => {
    const bundle = copyOf(genuine());
    (bundle.dsseEnvelope as { payloadType: string }).payloadType = "text/plain";
    expect(reasonOf(bundle)).toBe("PAYLOAD_TYPE");
  });

  it("a statement that is no JSON is refused", () => {
    const bundle = copyOf(genuine());
    (bundle.dsseEnvelope as { payload: string }).payload = Buffer.from("{ no").toString("base64");
    expect(reasonOf(bundle)).toBe("STATEMENT_INVALID");
  });

  it("an edited statement is the signature's to refuse, with the library's code", () => {
    expect(reasonOf(withStatement(genuine(), (s) => (s.x = 1)))).toMatch(/^[A-Z_]+_ERROR$/u);
  });
});

describe("what the verifier is asked and what it vouches for", () => {
  it("the issuer must be GitHub Actions", () => {
    const verify = vi.spyOn(Verifier.prototype, "verify");
    verifyBundle(genuine(), trustedRoot());
    expect(verify).toHaveBeenCalledOnce();
    expect(verify.mock.calls[0]?.[1]).toEqual({ extensions: { issuer: GITHUB_ISSUER } });
    expect(GITHUB_ISSUER).toBe("https://token.actions.githubusercontent.com");
  });

  it("a verifier that names no signer, or a signer with no identity, vouches for nothing", () => {
    for (const signer of [{}, { identity: undefined }, { identity: { oids: [] } }]) {
      vi.spyOn(Verifier.prototype, "verify").mockReturnValue(signer as never);
      expect(reasonOf(genuine())).toBe("NO_IDENTITY");
    }
  });

  it("a bundle that carries no log entry has no log index to report", () => {
    vi.spyOn(Verifier.prototype, "verify").mockReturnValue({
      identity: {
        subjectAlternativeName: "https://github.com/x/y/.github/workflows/z.yml@refs/tags/v1.0.0",
      },
    } as never);
    const bundle = copyOf(genuine());
    (bundle.verificationMaterial as { tlogEntries: unknown[] }).tlogEntries = [];
    expect(reasonOf(bundle)).toBe("NO_IDENTITY");
  });

  it("an identity and a log entry are what the bundle gives back, with the facts of the certificate", () => {
    vi.spyOn(Verifier.prototype, "verify").mockReturnValue({
      identity: { subjectAlternativeName: "san", oids: [] },
    } as never);
    const verified = verifyBundle(genuine(), trustedRoot());
    expect(verified.identity).toBe("san");
    expect(verified.logIndex).toMatch(/^\d+$/u);
    expect(verified.certificate).toEqual({
      runner: undefined,
      trigger: undefined,
      repository: undefined,
      digest: undefined,
      ref: undefined,
    });
  });

  it("a certificate that has no extensions has no facts", () => {
    vi.spyOn(Verifier.prototype, "verify").mockReturnValue({
      identity: { subjectAlternativeName: "san" },
    } as never);
    expect(verifyBundle(genuine(), trustedRoot()).certificate.runner).toBeUndefined();
  });
});

describe("the facts of a certificate, at the edges", () => {
  it("an entry with no OID is none; so are other OIDs", () => {
    const value = Buffer.from([0x0c, 1, 0x61]);
    expect(certificateFacts([{ value }]).runner).toBeUndefined();
    expect(certificateFacts([{ oid: { id: [] }, value }]).runner).toBeUndefined();
  });
});
