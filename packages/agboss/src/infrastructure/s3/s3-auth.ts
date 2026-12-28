import { AwsCredentialSource, type ResolvedAwsAuth } from "../../cloud/aws-credentials.js";
import { signAwsRequest } from "../../cloud/aws-sigv4.js";
import { secretsRenewed } from "../../cloud/renewed-request.js";
import type { Secret } from "../../environments/secret.js";
import { secretAccepted, secretInvalidate } from "../../environments/secret-verdicts.js";
import { errorWithoutEchoed, withoutEchoed } from "../../models/echoed-secrets.js";
import { sentOf, type SentSecret } from "../../models/secret-refusals.js";
import type { Clock } from "../clock.js";
import { isExpiredKeys, isRefusedKeys, type S3Answer } from "./s3-answers.js";

/**
 * How an S3 request is signed (#1400): the keys of `AwsAuth` — a role the workload runs as (`AwsAuth.iam()`:
 * environment keys, EKS Pod Identity, IRSA, the ECS task role, the EC2 instance profile) or keys held in secrets —
 * read at every request, for a cloud store may rotate them (#1619) — and Signature Version 4 of `cloud/aws-sigv4.ts`,
 * with `x-amz-security-token` when the keys are temporary. Loaded on the store's first request, so the root import of the
 * package loads no signer and no credential chain.
 */

/** What signs one request. */
export interface S3SignInput {
  readonly method: string;
  readonly url: URL;
  /** The headers sent besides the ones signing adds, lower-case names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
}

/** The headers a signature adds, and the keys it was made with: the id, and the secrets that held them. */
export interface S3Signed {
  readonly headers: Readonly<Record<string, string>>;
  readonly accessKeyId: string;
  readonly sent: readonly SentSecret[];
}

/** What the store signs and renews its keys with. */
export interface S3Signer {
  sign(input: S3SignInput): Promise<S3Signed>;
  /** The store's `fetch` for a signed request: an error answer, or an error thrown in its place, comes back without the keys it was signed with. */
  fetchOf(signed: S3Signed): typeof fetch;
  /**
   * What an answer says of the keys of its request, and whether that request may go once more: refused as expired, a role's
   * keys are renewed by the next signature, and secrets a cloud store rotates are fetched again and hold other values now. Any
   * other refusal of the keys has them fetched for the next request only: this one may have run, and what it wrote may be erased
   * by now. `signal` cuts the wait for the secret stores: the request does not go again.
   */
  renewed(answer: S3Answer, signed: S3Signed, signal?: AbortSignal): Promise<boolean>;
}

/** What a signer works with. */
export interface S3SignerParts {
  readonly auth: ResolvedAwsAuth;
  /** The secrets `auth`'s keys are read from; none for a role. */
  readonly secrets: readonly Secret[];
  readonly region: string;
  readonly environment: NodeJS.ProcessEnv;
  /** The store's raw `fetch`: the credential requests go through it with timeouts of their own. */
  readonly fetch: typeof fetch;
  readonly clock: Clock;
}

export function s3SignerOf(parts: S3SignerParts): S3Signer {
  const source = new AwsCredentialSource({
    auth: parts.auth,
    region: parts.region,
    environment: parts.environment,
    fetch: parts.fetch,
    clock: parts.clock,
  });
  return {
    async sign({ method, url, headers, body }) {
      // read in one turn with the keys: the values this request is signed with
      // Stryker disable next-line BooleanLiteral: S3 never passes sent to judged/isBesideAnother; isHeader is unused on this path
      const sent = sentOf(parts.secrets.map((secret) => ({ secret, isHeader: false })));
      const credentials = await source.credentials();
      const signed = signAwsRequest(
        {
          method,
          host: url.host,
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers,
          body,
          service: "s3",
          region: parts.region,
          now: parts.clock.now(),
        },
        credentials,
      );
      return { headers: signed, accessKeyId: credentials.accessKeyId, sent };
    },
    fetchOf: (signed) => async (input, init) => {
      const response = await parts.fetch(input, init).catch((error: unknown) => {
        throw errorWithoutEchoed(error, keysIn(signed));
      });
      return response.ok ? response : withoutEchoed(response, keysIn(signed));
    },
    async renewed(answer, { accessKeyId, sent }, signal) {
      if (parts.auth.kind === "iam") {
        if (!isExpiredKeys(answer)) return false;
        source.rejected(accessKeyId);
        return true;
      }
      if (answer.ok) for (const one of sent) secretAccepted(one.secret, one.value);
      if (!isRefusedKeys(answer)) return false;
      for (const one of sent) secretInvalidate(one.secret, one.value);
      return isExpiredKeys(answer) && (await secretsRenewed(sent, signal));
    },
  };
}

/** What a signed request carried, and what it was signed with: its secrets' values, the signature, a role's session token. */
const keysIn = ({ headers, sent }: S3Signed): string[] => [
  ...sent.map((one) => one.value),
  ...Object.entries(headers)
    .filter(([name]) => /^(?:authorization|x-amz-security-token)$/i.test(name))
    .map(([, value]) => value),
];
