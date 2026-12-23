import { AwsCredentialSource, type ResolvedAwsAuth } from "../../cloud/aws-credentials.js";
import { signAwsRequest } from "../../cloud/aws-sigv4.js";
import type { Clock } from "../clock.js";

/**
 * How an S3 request is signed (#1400): the keys of `AwsAuth` — a role the workload runs as (`AwsAuth.iam()`:
 * environment keys, EKS Pod Identity, IRSA, the ECS task role, the EC2 instance profile) or keys held in secrets —
 * and Signature Version 4 of `cloud/aws-sigv4.ts`, with `x-amz-security-token` when the keys are temporary. Loaded on
 * the store's first request, so the root import of the package loads no signer and no credential chain.
 */

/** What signs one request. */
export interface S3SignInput {
  readonly method: string;
  readonly url: URL;
  /** The headers sent besides the ones signing adds, lower-case names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
}

/** The headers a signature adds, and the keys it was made with (the id a refusal of expired keys names). */
export interface S3Signed {
  readonly headers: Readonly<Record<string, string>>;
  readonly accessKeyId: string;
}

/** What the store signs and renews its keys with. */
export interface S3Signer {
  sign(input: S3SignInput): Promise<S3Signed>;
  /** The keys of `accessKeyId` were refused as expired: the next request renews them. */
  rejected(accessKeyId: string): void;
}

/** What a signer works with. */
export interface S3SignerParts {
  readonly auth: ResolvedAwsAuth;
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
      return { headers: signed, accessKeyId: credentials.accessKeyId };
    },
    rejected: (accessKeyId) => {
      source.rejected(accessKeyId);
    },
  };
}
