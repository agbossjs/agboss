/**
 * How a cloud secret store spells a place (#1619): the defaults a descriptor leaves out filled in, a URL as its origin, a Vault
 * mount without its outer slashes, an AWS ARN as its name — so two spellings of one secret compare as one. Texts only: nothing
 * is read or resolved here, and a setting that is not read yet stays the `$VARIABLE` it is.
 */

/** The public endpoint of AWS Secrets Manager in a region (China's partition has its own suffix). */
export const awsSecretsEndpointOf = (region: string): string =>
  `https://secretsmanager.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}/`;

/** The public endpoint of Google Secret Manager. */
export const GCP_SECRETS_ENDPOINT = "https://secretmanager.googleapis.com";

/** Where a secret is, in one spelling. */
export interface CanonicalPlace {
  readonly store: string;
  readonly id: string;
  /** The AWS account an ARN names; a name says none, so it may be any. */
  readonly account?: string | undefined;
}

type Settings = Readonly<Record<string, string>>;

const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : url);
const withoutOuterSlashes = (path: string): string => path.replace(/^\/+|\/+$/g, "");

/** `arn:aws:secretsmanager:<region>:<account>:secret:<name>-<six characters>`. */
const SECRET_ARN = /^arn:[^:]+:secretsmanager:[^:]*:([^:]*):secret:(.+)$/;
const ARN_SUFFIX = /-[A-Za-z0-9]{6}$/;

/** The settings of a store of `kind` in one spelling. */
function canonicalSettings(kind: string, settings: Settings): Settings {
  if (kind === "aws-secrets-manager")
    return {
      ...settings,
      endpoint: originOf(settings.endpoint ?? awsSecretsEndpointOf(settings.region ?? "")),
    };
  if (kind === "gcp-secret-manager")
    return { ...settings, endpoint: originOf(settings.endpoint ?? GCP_SECRETS_ENDPOINT) };
  return {
    ...settings,
    address: originOf(settings.address ?? ""),
    namespace: withoutOuterSlashes(settings.namespace ?? ""),
    mount: withoutOuterSlashes(settings.mount ?? ""),
  };
}

/** The place of the secret `id` in a store of `kind` whose settings that say where it is are `settings`. */
export function canonicalPlaceOf(kind: string, settings: Settings, id: string): CanonicalPlace {
  const store = [
    kind,
    ...Object.entries(canonicalSettings(kind, settings))
      .sort(([one], [other]) => one.localeCompare(other))
      .map(([name, value]) => `${name}=${value}`),
  ].join("|");
  const arn = kind === "aws-secrets-manager" ? SECRET_ARN.exec(id) : null;
  return arn === null
    ? { store, id }
    : { store, id: String(arn[2]).replace(ARN_SUFFIX, ""), account: arn[1] };
}
