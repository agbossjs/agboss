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

/** What the Fulcio certificate says of the build: read from its extensions, which the signature and the chain vouch for, never from the statement a build wrote about itself. */
export interface CertificateFacts {
  /** `github-hosted` or `self-hosted` (OID 1.3.6.1.4.1.57264.1.11). */
  readonly runner: string | undefined;
  /** The event that started the workflow (`.20`): `push`, `release`… */
  readonly trigger: string | undefined;
  /** The repository's URL (`.12`). */
  readonly repository: string | undefined;
  /** The commit the workflow ran on (`.13`). */
  readonly digest: string | undefined;
  /** The ref it ran on (`.14`). */
  readonly ref: string | undefined;
}

/** What a verified bundle proves. */
export interface VerifiedBundle {
  /** The certificate's subject alternative name: `<repository>/<workflow>@<ref>` for GitHub Actions. */
  readonly identity: string;
  /** The in-toto statement the signature covers. */
  readonly statement: unknown;
  /** The Rekor log index of the entry the bundle carries (as a text). */
  readonly logIndex: string;
  readonly certificate: CertificateFacts;
}

interface OidPair {
  readonly oid?: { readonly id: readonly number[] } | undefined;
  readonly value: Uint8Array;
}

/** Where a DER value starts and how long it is, from its length bytes (short form, or long form of one or two bytes); undefined for any other. */
function derFrame(
  value: Uint8Array,
): { readonly start: number; readonly length: number } | undefined {
  const first = value[1] ?? 0;
  if (first < 0x80) return { start: 2, length: first };
  const count = first & 0x7f;
  // no length bytes (0x80) is the indefinite length, which DER does not have
  if (count === 0 || count > 2) return undefined;
  let length = 0;
  for (let i = 0; i < count; i++) length = length * 256 + (value[2 + i] ?? 0);
  return { start: 2 + count, length };
}

/** The text of a DER UTF8String (tag 0x0c, short or long length form); undefined for anything else. */
export function derText(value: Uint8Array): string | undefined {
  if (value[0] !== 0x0c) return undefined;
  const frame = derFrame(value);
  return frame !== undefined && frame.start + frame.length === value.length
    ? Buffer.from(value.subarray(frame.start)).toString("utf8")
    : undefined;
}

const FULCIO = "1.3.6.1.4.1.57264.1.";

/** The facts of the build in the certificate's extensions, by their OIDs. */
export function certificateFactsOf(oids: readonly OidPair[] | undefined): CertificateFacts {
  const text = (arc: number): string | undefined => {
    const found = oids?.filter((one) => one.oid?.id.join(".") === `${FULCIO}${String(arc)}`);
    // a name given twice is a name that cannot be trusted
    const only = found?.length === 1 ? found.at(0) : undefined;
    return only === undefined ? undefined : derText(only.value);
  };
  return {
    runner: text(11),
    trigger: text(20),
    repository: text(12),
    digest: text(13),
    ref: text(14),
  };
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
export function codeOf(error: unknown): string {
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
    const signed = signer.identity;
    const [entry] = bundle.verificationMaterial.tlogEntries;
    if (signed?.subjectAlternativeName === undefined || entry === undefined)
      throw new BundleRejected("NO_IDENTITY");
    return {
      identity: signed.subjectAlternativeName,
      statement,
      logIndex: entry.logIndex,
      certificate: certificateFactsOf(signed.oids),
    };
  } catch (error) {
    if (error instanceof BundleRejected) throw error;
    throw new BundleRejected(codeOf(error));
  }
}
