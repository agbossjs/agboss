/** The texts of a `@PiiPolicy`'s model detection (`model`, #120). */

/** The instructions: which kinds to find, and the answer's shape. */
export const piiDetectionInstructions = (kinds: readonly string[]): string =>
  [
    "You find personal data in a text. Look only for these kinds:",
    kinds.map((kind) => `- ${kind}`).join("\n"),
    'Answer with JSON only: {"found":[{"kind":"<one of the kinds>","text":"<the exact text as it appears>"}]}.',
    'Copy each text exactly, character for character. Nothing found: {"found":[]}.',
  ].join("\n");

/** The second question on values that the text does not hold as the model wrote them: they are its own answer right before it. */
export const PII_VERBATIM_REQUEST = [
  "These texts do not stand in the text as you wrote them.",
  "For each, copy the exact text that is there, character for character, with its kind.",
  'Leave out one that the text does not hold. Answer with the same JSON only; none left: {"found":[]}.',
].join("\n");

/** What the agent reads when its answer used a token no value stands for (S9). */
export const unknownTokenMessage = (tokens: readonly string[]): string =>
  `Tool error: ${tokens.join(", ")} ${tokens.length === 1 ? "is" : "are"} not a token of this conversation — use only the tokens you were given, exactly as written.`;
