import { createHash } from "node:crypto";
import { ConfigError } from "../../core/error-families/config-errors.js";

/**
 * The salt the surrogates of promoted eval cases are made under (#885, decisions 54 and 61): scoped
 * to the project, never to an export or a suite, and never the production `piiSecret` — so a rotation
 * of that secret (`previousPiiSecret`) leaves every committed suite and cassette as it was, and CI
 * needs no production key. It is a salt, not a secret: surrogates are made of already-masked tokens,
 * never of a raw value, so nothing here can be turned back into personal data.
 */

/** The label of the default salt: a new scheme is a new label. */
const SALT_LABEL = "agboss/eval/surrogate-salt/v1:";

/** The label of a salt's fingerprint. */
const FINGERPRINT_LABEL = "agboss/eval/surrogate-salt-fingerprint/v1:";

/**
 * The project's surrogate salt: `sha256("agboss/eval/surrogate-salt/v1:" + applicationName)` in hex,
 * or the text of the committed override (`eval/surrogate.salt`) trimmed, when the project has one.
 */
export function surrogateSaltOf(applicationName: string, override?: string): string {
  if (override === undefined)
    return createHash("sha256").update(`${SALT_LABEL}${applicationName}`).digest("hex");
  const salt = override.trim();
  if (salt === "")
    throw new ConfigError.EvalCase({
      message:
        "[eval.surrogate-salt-empty] eval/surrogate.salt is empty: write a salt or delete the file",
    });
  return salt;
}

/** What an export's header records of the salt (16 hex digits): it names the salt, never reveals it. */
export const surrogateSaltFingerprint = (salt: string): string =>
  createHash("sha256").update(`${FINGERPRINT_LABEL}${salt}`).digest("hex").slice(0, 16);
