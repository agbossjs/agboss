import { firstLineOf } from "./first-line.js";

/**
 * What an AWS error may say of itself (#1618). A refused signature's message goes on with the canonical
 * request AWS expected — its signed headers, `x-amz-security-token` among them: a message is kept up to there,
 * and only its first line.
 */
const CANONICAL = "The Canonical String for this request should have been";

/** `text` without the canonical request a refused signature quotes: its first line, cut to `most`. */
export function awsErrorTextOf(text: string, most: number): string {
  const at = text.indexOf(CANONICAL);
  return firstLineOf(at < 0 ? text : text.slice(0, at), most).trimEnd();
}
