import { bundleFromJSON, isBundleWithDsseEnvelope } from "@sigstore/bundle";
import { toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";

/**
 * The cryptographic half of the provenance check (#1485): one Sigstore bundle against the trusted root. The
 * library checks the DSSE signature against the Fulcio certificate, the certificate's chain and its validity at
 * the time the transparency log integrated the entry, the entry's inclusion in Rekor and the issuer of the
 * identity. What it returns is only what those checks proved — the identity of the signer and the statement the
 * signature covers — for the claims of the package to be compared to (`claims.ts`). Pure JavaScript, no binary,
 * no network: the trusted root is handed in.
 */

/** The trusted root the verifier checks a bundle against (the Sigstore public-good instance's, as TUF serves it). */
export type TrustedRootData = Parameters<typeof toTrustMaterial>[0];

/** The issuer a GitHub Actions workflow's certificate carries. */
export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";

/** What a verified bundle proves. */
export interface VerifiedBundle {
  /** The certificate's subject alternative name: `<repository>/<workflow>@<ref>` for GitHub Actions. */
  readonly identity: string;
  /** The in-toto statement the signature covers. */
  readonly statement: unknown;
  /** The Rekor log index of the entry the bundle carries (as a text). */
  readonly logIndex: string;
}

/** A bundle that does not verify: the library's own code for it, never its message or any text of the bundle. */
export class BundleRejected extends Error {
  override name = "BundleRejected";
  constructor(readonly reasonCode: string) {
    super(`the bundle is rejected (${reasonCode})`);
  }
}

const IN_TOTO = "application/vnd.in-toto+json";

/** The library's error code (`SIGNATURE_ERROR`, `CERTIFICATE_ERROR`…), or a name of ours for a bundle it cannot read. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z_]{3,40}$/u.test(code) ? code : "BUNDLE_INVALID";
}

/** The statement of a DSSE bundle as JSON; the payload type must be in-toto's. */
function statementOf(bundle: ReturnType<typeof bundleFromJSON>): unknown {
  if (!isBundleWithDsseEnvelope(bundle)) throw new BundleRejected("NOT_A_DSSE_BUNDLE");
  const { dsseEnvelope } = bundle.content;
  if (dsseEnvelope.payloadType !== IN_TOTO) throw new BundleRejected("PAYLOAD_TYPE");
  try {
    return JSON.parse(dsseEnvelope.payload.toString("utf8")) as unknown;
  } catch {
    throw new BundleRejected("STATEMENT_INVALID");
  }
}

/**
 * Verifies `bundleJson` (as npm serves it) against `root`; throws `BundleRejected` for any bundle it cannot
 * vouch for — a signature that does not cover the payload, a certificate no trusted authority issued or one
 * outside its validity, a log entry that is not included, an issuer that is not GitHub Actions.
 */
export function verifyBundle(bundleJson: unknown, root: TrustedRootData): VerifiedBundle {
  try {
    const bundle = bundleFromJSON(bundleJson);
    const statement = statementOf(bundle);
    const signer = new Verifier(toTrustMaterial(root)).verify(toSignedEntity(bundle), {
      extensions: { issuer: GITHUB_ISSUER },
    });
    const identity = signer.identity?.subjectAlternativeName;
    const [entry] = bundle.verificationMaterial.tlogEntries;
    if (identity === undefined || entry === undefined) throw new BundleRejected("NO_IDENTITY");
    return { identity, statement, logIndex: entry.logIndex };
  } catch (error) {
    if (error instanceof BundleRejected) throw error;
    throw new BundleRejected(codeOf(error));
  }
}
