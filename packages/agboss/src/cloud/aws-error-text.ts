import { firstLineOf } from "./first-line.js";

/**
 * What an AWS error may say of itself (#1618). A refused signature's message goes on with the canonical
 * request AWS expected — its signed headers, `x-amz-security-token` among them: a message is kept up to there,
 * and only its first line.
 */
// Stryker disable next-line Regex: equivalent: the greedy `[\s\S]*` reaches the end of the text with or without its `$`
const CANONICAL = /\s*The Canonical String for this request should have been[\s\S]*$/;

/** `text` without the canonical request a refused signature quotes: its first line, cut to `most`. */
export const awsErrorTextOf = (text: string, most: number): string =>
  firstLineOf(text.replace(CANONICAL, ""), most);
