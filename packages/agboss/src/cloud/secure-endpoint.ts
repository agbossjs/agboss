import { ConfigError } from "../core/error-families/config-errors.js";

/**
 * Where a cloud driver sends its signed requests and its keys (#1618): an `https:` URL, or `http:` only to this
 * machine (a local proxy, an emulator). A plain-text hop anywhere else would carry a key, a bearer or a signed
 * request in the clear.
 */

const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `text` as the endpoint `setting` names, or a refusal that names the setting and never the URL. */
export function secureEndpointOf(
  text: string,
  setting: string,
  // Stryker disable next-line StringLiteral: family is only compared against "option", so any other default behaves the same
  family: "model-provider" | "option" = "model-provider",
): URL {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (
    url === undefined ||
    !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
  )
    throw family === "option"
      ? new ConfigError.Option({
          message: `${setting} must be an https URL (http only to localhost, 127.0.0.1 or [::1])`,
        })
      : new ConfigError.ModelProvider({
          message: `${setting} must be an https URL (http only to localhost, 127.0.0.1 or [::1])`,
        });
  return url;
}
