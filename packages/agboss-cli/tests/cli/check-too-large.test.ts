import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const TOO_LARGE = fixture("cli/too-large.application.ts");

/** The walk to its limit, and the whole check around it. */
const CHECK_TIMEOUT = 120_000;

describe("#1756 AC1: agboss check on a flow too large to check", () => {
  it(
    "exits 3 and names the workflow, the undo action and the actions that share it",
    { timeout: CHECK_TIMEOUT },
    async () => {
      const call = await agboss(["check", "--json", "--application", TOO_LARGE], process.cwd());

      expect(call.code).toBe(3);
      const { problems } = envelope(call).result as {
        problems: { code: string; message: string }[];
      };
      const [tooLarge] = problems.filter(({ code }) => code === "flow.analysis-too-large");
      expect(tooLarge?.message).toMatch(
        /trip-workflow: the undo of its actions cannot be checked — more than 20000 combinations of open actions that share one undo action: undo-booking-action \(compensates book-\d+-action(, book-\d+-action){4}, … 12 more\)/,
      );
    },
  );
});
