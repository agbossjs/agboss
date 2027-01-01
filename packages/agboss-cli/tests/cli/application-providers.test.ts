import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

/** What `@Application({ providers })` lists is what every command builds a workflow's components with, as `createApp` does. */

const ARCHIVE = fixture("cli/rag-connection.application.ts");
const URL_OF_TEN = { ARCHIVE_URL: "http://ten" };

describe("a knowledge base over a connection the application lists", () => {
  it("agboss check accepts it, with its secret unset and with it set", async () => {
    const argv = ["check", "--application", ARCHIVE, "--json"];
    const unset = await agboss(argv);
    const set = await agboss(argv, process.cwd(), URL_OF_TEN);

    expect(envelope(unset)).toMatchObject({ ok: true, result: { problems: [] } });
    expect(envelope(set)).toMatchObject({ ok: true, result: { problems: [] } });
  });

  it("agboss rag index builds it with the secret of the environment", async () => {
    const call = await agboss(
      ["rag", "index", "--application", ARCHIVE, "--json"],
      process.cwd(),
      URL_OF_TEN,
    );

    expect(envelope(call)).toMatchObject({
      ok: true,
      result: { indexed: [{ name: "archive-rag", documents: 10 }] },
    });
  });

  it("agboss rag index with the secret unset fails naming the variable", async () => {
    const call = await agboss(["rag", "index", "--application", ARCHIVE]);

    expect(call.code).not.toBe(0);
    expect(call.stderr).toContain("[environment.missing-variable] ARCHIVE_URL is not set (url)");
  });
});
