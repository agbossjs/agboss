import { awsHostOf } from "./aws-region.js";

/**
 * How a cloud secret store spells a place (#1619): the defaults a descriptor leaves out filled in, a URL as its origin, every
 * endpoint of AWS as one, Vault's namespace, mount and id as one path, an AWS ARN as its name — so two spellings of one secret
 * compare as one. Texts only: nothing is read or resolved here, and a setting that is not read yet stays the `$VARIABLE` it is.
 * What only a request can tell — Google's project number and its id, a host name of one's own that leads to a store — is not
 * compared, and the wiki lists it.
 */

/** The public endpoint of AWS Secrets Manager in a region. */
export const awsSecretsEndpointOf = (region: string): string =>
  `https://${awsHostOf("secretsmanager", region)}/`;

/** The public endpoint of Google Secret Manager. */
export const GCP_SECRETS_ENDPOINT = "https://secretmanager.googleapis.com";

/** Where a secret is, in one spelling. */
export interface CanonicalPlace {
  readonly store: string;
  readonly id: string;
  /** The AWS account an ARN names, or the role a name is asked under; none when neither says, so it may be any. */
  readonly account?: string | undefined;
}

type Settings = Readonly<Record<string, string>>;

/** The scheme, the host and the port of a URL; the dot that may end a host says nothing. */
function originOf(url: string): string {
  if (!URL.canParse(url)) return url;
  const { protocol, hostname, port } = new URL(url);
  return `${protocol}//${hostname.replace(/\.$/, "")}${port === "" ? "" : `:${port}`}`;
}
const withoutOuterSlashes = (path: string): string => path.replace(/^\/+|\/+$/g, "");

/** AWS's own domains: whichever endpoint of a region is asked — public, dual-stack, FIPS, a VPC's — holds the region's secrets. */
const AWS_HOST =
  /\.(?:amazonaws\.(?:com|com\.cn|eu)|api\.aws|api\.amazonwebservices\.(?:com\.cn|eu))$/;

/** The endpoint of AWS Secrets Manager: its own as one, another (a stand-in) by its origin. */
const awsEndpointOf = (endpoint: string | undefined): string => {
  // Stryker disable next-line StringLiteral: next line short-circuits on endpoint === undefined, never reading origin
  const origin = originOf(endpoint ?? "");
  return endpoint === undefined || AWS_HOST.test(origin) ? "aws" : origin;
};

/** `arn:aws:secretsmanager:<region>:<account>:secret:<name>-<six characters>`. */
const SECRET_ARN = /^arn:[^:]+:secretsmanager:[^:]*:([^:]*):secret:(.+)$/;
const ARN_SUFFIX = /-[A-Za-z0-9]{6}$/;

/** The account of the role a store's login assumes (`arn:aws:iam::<account>:role/…`): the one its names are of. */
const ROLE_ARN = /^arn:[^:]+:iam::(\d+):role\//;

/** A store as its settings write it. */
export interface WrittenStore {
  readonly kind: string;
  /** The settings that say where it is. */
  readonly settings: Settings;
  /** The role its login assumes, when it names one. */
  readonly roleArn?: string | undefined;
}

const placed = (kind: string, settings: Settings): string =>
  [
    kind,
    ...Object.entries(settings)
      .sort(([one], [other]) => one.localeCompare(other))
      .map(([name, value]) => `${name}=${value}`),
  ].join("|");

function awsPlaceOf({ kind, settings, roleArn }: WrittenStore, id: string): CanonicalPlace {
  const store = placed(kind, { ...settings, endpoint: awsEndpointOf(settings.endpoint) });
  const arn = SECRET_ARN.exec(id);
  return arn === null
    ? { store, id, account: ROLE_ARN.exec(roleArn ?? "")?.[1] }
    : { store, id: String(arn[2]).replace(ARN_SUFFIX, ""), account: arn[1] };
}

/** One path in Vault, however its parts are shared out: a namespace may be a header or the start of the mount, and a KV v1 mount may take the start of the id. */
function vaultPlaceOf({ kind, settings }: WrittenStore, id: string): CanonicalPlace {
  const { address = "", namespace = "", mount = "", ...others } = settings;
  const path = [namespace, mount, id].map(withoutOuterSlashes).filter((part) => part !== "");
  return { store: placed(kind, { ...others, address: originOf(address) }), id: path.join("/") };
}

/** The place of the secret `id` in `written`, in one spelling. */
export function canonicalPlaceOf(written: WrittenStore, id: string): CanonicalPlace {
  const { kind, settings } = written;
  if (kind === "aws-secrets-manager") return awsPlaceOf(written, id);
  if (kind !== "gcp-secret-manager") return vaultPlaceOf(written, id);
  const endpoint = originOf(settings.endpoint ?? GCP_SECRETS_ENDPOINT);
  return { store: placed(kind, { ...settings, endpoint }), id };
}
