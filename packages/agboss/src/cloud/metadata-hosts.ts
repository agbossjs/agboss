import { isIPv4 } from "node:net";
import { ConfigError } from "../core/error-families/config-errors.js";

/**
 * Where credentials may be fetched from when a variable names the address (#1618): the link-local and
 * loopback addresses of the clouds' identity agents and nothing else. A URL an environment variable names —
 * `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `IDENTITY_ENDPOINT` — is followed only when its host is one of these
 * (SSRF): a variable set to `https://evil.example.com` must never receive a token request. The other metadata
 * services (ECS, EC2's IMDS, Azure's IMDS, Google's metadata server) are at fixed addresses, never a variable's.
 */

/** The service a URL is to be taken from. */
export type MetadataService = "pod-identity" | "azure-identity";

const HOSTS: Readonly<Record<MetadataService, readonly string[]>> = {
  // EKS Pod Identity (IPv4 and IPv6), and a local agent
  "pod-identity": ["169.254.170.23", "[fd00:ec2::23]", "127.0.0.1", "[::1]", "localhost"],
  // an Azure identity endpoint (App Service, Container Apps, Arc): a loopback or a link-local address
  "azure-identity": ["127.0.0.1", "[::1]", "localhost"],
};

/** IPv4's link-local block, 169.254.0.0/16: an IPv4 address (never a name such as `169.254.1.1.evil.com`) that starts so. */
const isLinkLocal = (host: string): boolean => isIPv4(host) && host.startsWith("169.254.");

/**
 * `text` as a URL of `service`'s host, or a refusal that names the setting and the hosts allowed, never the
 * URL (it may hold a secret).
 */
export function metadataUrlOf(text: string, service: MetadataService, setting: string): URL {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  const allowed = HOSTS[service];
  if (
    url === undefined ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !(allowed.includes(url.hostname) || (service === "azure-identity" && isLinkLocal(url.hostname)))
  )
    throw new ConfigError.ModelProvider({
      message: `${setting} is not a ${service} metadata address (${allowed.join(", ")})`,
    });
  return url;
}
