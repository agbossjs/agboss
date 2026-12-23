import { ConfigError } from "../core/error-families/config-errors.js";

/**
 * The headers as the platform takes them. A value it refuses (a line break) would be quoted in its error: the
 * refusal says whose request it is and none of them, and keeps no cause.
 */
export function wireHeadersOf(headers: RequestInit["headers"], who: string): Headers {
  try {
    return new Headers(headers);
  } catch {
    throw new ConfigError.ModelProvider({
      message: `${who}: a request header holds a character a header cannot carry`,
    });
  }
}
