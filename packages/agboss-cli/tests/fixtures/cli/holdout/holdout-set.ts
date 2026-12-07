// The hidden cases of the holdout fixture (#1468): the set the tests publish; the digest of it is the `holdoutReference` the suite
// pins (`eval-suites/lookup-agent.eval-suite.ts` writes it as a literal, as a project's file does).
export const HIDDEN_CASES = [
  { name: "hidden-alpha", input: "first hidden question" },
  { name: "hidden-beta", input: "second hidden question" },
  {
    name: "hidden-gamma",
    input: "CANARY-5d1e77-hidden-marker",
    expected: { finish: "CANARY-5d1e77-hidden-marker" },
  },
];
