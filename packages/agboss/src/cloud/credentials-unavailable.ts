import { ConfigError } from "../core/error-families/config-errors.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { ModelFailure } from "../models/model-failure.js";
import { ModelProviderFailureError } from "../models/transport/failure-error.js";

/**
 * No credentials at all, told apart from an outage (review 0.1.4 M-5). The last link of a credential chain is the
 * instance metadata service: on a laptop or in CI it is no service, and its silence — a timeout, a refused
 * connection — would read as the provider's outage and fail over to the fallback, hiding a forgotten key. It is a
 * configuration error (`ConfigError.CredentialsUnavailable`, never a fallback's) only when all three hold: the
 * driver's `auth` was left out (an explicit `AwsAuth.iam()` says the host is a cloud's), no cloud workload's
 * credentials are hinted at in the process's variables, and the metadata service has never answered in this
 * process. Said once per process in the framework's log.
 */

/** The variables a cloud workload's credentials come with: one set, the host is a cloud's. */
const WORKLOAD_HINTS = [
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "IDENTITY_ENDPOINT",
  "AZURE_FEDERATED_TOKEN_FILE",
  "GCE_METADATA_HOST",
  "KUBERNETES_SERVICE_HOST",
];

const CODE = "model-provider.credentials-unavailable";

/** What this process has seen: a metadata service that answered once is a cloud host's, its silence an outage. */
// Stryker disable next-line ObjectLiteral: both flags are only read as booleans, so undefined behaves like false
const seen = { metadataAnswered: false, warned: false };

/** What a credential chain's last link knows of its call. */
export interface ChainEnd {
  /** The driver's `auth` was left out (defaulted), not set explicitly. */
  readonly defaulted: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly log?: FrameworkLog | undefined;
  /** What to set, named in the error and the warning. */
  readonly advice: string;
}

const hinted = (environment: NodeJS.ProcessEnv): boolean =>
  WORKLOAD_HINTS.some((name) => (environment[name] ?? "") !== "");

/** Whether `error` is the metadata service's silence: no answer in time, or no connection. */
const isSilence = (error: unknown): boolean =>
  error instanceof ModelProviderFailureError &&
  (error.failure === ModelFailure.Timeout || error.failure === ModelFailure.NetworkError);

/** The error the chain's last link fails with: `CredentialsUnavailable` when all three hold, else `error` as it is. */
function unavailableOr(error: unknown, end: ChainEnd): unknown {
  if (!end.defaulted || seen.metadataAnswered || hinted(end.environment) || !isSilence(error))
    return error;
  const message = `no credentials: none in the process's variables, no cloud workload's, and the instance metadata service did not answer — ${end.advice}`;
  if (!seen.warned && end.log !== undefined) {
    seen.warned = true;
    end.log.warn(CODE, message);
  }
  return new ConfigError.CredentialsUnavailable({ message, cause: error });
}

/**
 * The chain's last link — the instance metadata service — read: its answer remembered for the process (from then on
 * its silence is an outage), its failure `CredentialsUnavailable` when all three hold.
 */
export async function lastLinkOf<T>(read: () => Promise<T>, end: ChainEnd): Promise<T> {
  try {
    const answer = await read();
    seen.metadataAnswered = true;
    return answer;
  } catch (error) {
    throw unavailableOr(error, end);
  }
}
