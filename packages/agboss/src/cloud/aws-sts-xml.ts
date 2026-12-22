import { ConfigError } from "../core/error-families/config-errors.js";
import { awsErrorTextOf } from "./aws-error-text.js";
import type { AwsTemporaryCredentials } from "./aws-sigv4.js";
import { headerValueOf } from "./credential-fetch.js";

/**
 * What STS answers, read with no XML library (#1618): its responses are flat and its tag names fixed, so
 * one tag's text is found by name. Nothing of the answer but those fields is read, and a refusal names
 * the error's code, never the request or a key.
 */

const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

/** The text of the first `<tag>` of `xml`, its entities decoded; none when the tag is not there. */
export function tagOf(xml: string, tag: string): string | undefined {
  const found = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  if (found === null) return undefined;
  // Stryker disable next-line OptionalChaining: equivalent: a match always has its group ([^<]* matches the empty text)
  return found[1]?.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ENTITIES[entity] ?? entity);
}

const refused = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `AWS credentials: ${what}` });

/** The temporary credentials of an `AssumeRole` or `AssumeRoleWithWebIdentity` answer. */
export function credentialsOfStsXml(xml: string): AwsTemporaryCredentials {
  const accessKeyId = tagOf(xml, "AccessKeyId");
  const secretAccessKey = tagOf(xml, "SecretAccessKey");
  const sessionToken = tagOf(xml, "SessionToken");
  const expiration = Date.parse(String(tagOf(xml, "Expiration")));
  if (accessKeyId === undefined || secretAccessKey === undefined || sessionToken === undefined)
    throw refused("the STS answer holds no credentials");
  if (Number.isNaN(expiration)) throw refused("the STS answer holds no usable Expiration");
  return {
    accessKeyId: headerValueOf(accessKeyId, "the STS answer's AccessKeyId"),
    secretAccessKey,
    sessionToken: headerValueOf(sessionToken, "the STS answer's SessionToken"),
    expiresAt: expiration,
  };
}

/** The most of a refusal's message quoted. */
const MOST_SHOWN = 200;

/** What a refused STS call says: its error code and its message's first line, never a canonical request it quotes. */
export function refusalOfStsXml(status: number, xml: string): ConfigError.ModelProvider {
  const code = tagOf(xml, "Code") ?? "no error code";
  const message = awsErrorTextOf(tagOf(xml, "Message") ?? "", MOST_SHOWN);
  return refused(`STS answered ${String(status)} (${code}${message === "" ? "" : `: ${message}`})`);
}
