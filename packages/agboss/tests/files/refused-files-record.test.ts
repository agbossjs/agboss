/**
 * #899: a call whose files a block rule or a guardrail refused is recorded with the refusal as every other failed call is:
 * its class line and its text are there when the record is read back from the store, and what the text quotes is masked.
 */
import { beforeEach, describe, expect } from "vitest";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import {
  GuardrailVerdict,
  InputGuardrail,
  PiiKind,
  PiiPolicy,
  type GuardrailContent,
} from "../../src/index.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { FETCHABLE, FetchTool, inline, readerApplication } from "./reader.factory.js";

const SSN = "536-22-8145";
const EMAIL = "zoe@example.com";

@PiiPolicy({
  name: "letters-pii-policy",
  description: "Refuses social security numbers, hides emails",
  rules: [PiiKind.UsSsn.block("No SSN please."), PiiKind.Email.mask()],
})
class LettersPiiPolicy {}

/** Blocks every file and says whose it is. */
@InputGuardrail({ name: "letters-guardrail", description: "Reads the letters" })
class LettersGuardrail {
  check({ files }: GuardrailContent): GuardrailVerdict {
    return files.length === 0
      ? GuardrailVerdict.passed()
      : GuardrailVerdict.blocked(`Not the letter of ${EMAIL}.`);
  }
}

const reader = readerApplication({
  files: ModelFiles.of({
    sources: [FileSource.ToolResults],
    views: [FileView.Transcription],
    guardToolResultFiles: true,
  }),
  providers: [InMemoryFileRepository],
  piiPolicies: [LettersPiiPolicy],
  guardrails: [LettersGuardrail],
  storage: sqliteTestStorage({ keyed: false, pii: { secret: "PII_APP_KEY" } }),
  keepsHistory: true,
});
const test = testWith(reader.Application, { storage: "listed" });

const letter = (text: string) => inline(Buffer.from(text), "text/plain", "letter.txt");

beforeEach(() => {
  FETCHABLE.clear();
});

describe("#899: the record of a call whose files were refused", () => {
  test.for([
    {
      by: "a block rule",
      text: `my number is ${SSN}`,
      error: {
        name: "PiiError.Refused",
        code: "pii.refused",
        lineage: ["pii.refused", "pii", "agboss"],
        message: "PII of kind us-ssn refused the message: No SSN please.",
      },
    },
    {
      by: "a guardrail",
      text: "good morning",
      error: {
        name: "GuardrailError.Blocked",
        code: "guardrail.blocked",
        lineage: ["guardrail.blocked", "guardrail", "agboss"],
        message: expect.stringMatching(
          /^Guardrail "letters-guardrail" blocked the execution: Not the letter of .+\.$/u,
        ) as string,
      },
    },
  ])(
    "$by: its class line and its text are read back, and no value",
    async ({ text, error }, { app, mockModel }) => {
      FETCHABLE.set("letter", letter(text));
      mockModel(reader.Agent).thenReturn(
        callTool(FetchTool, { name: "letter" }),
        replyWith("refused"),
      );

      const result = await execute(
        app,
        reader.Start,
        { document: letter("read my letter") },
        { includeRecord: true },
      );

      const [kept] = await app
        .resolve(ExecutionHistoryRepository)
        .findAllByExecutionId(result.executionId);
      const refused = [{ status: "failed", error }];
      expect(kept?.toolCalls).toMatchObject(refused);
      expect(result.record?.toolCalls).toMatchObject(refused);
      for (const told of [kept, result.record]) {
        expect(JSON.stringify(told)).not.toContain(SSN);
        expect(JSON.stringify(told)).not.toContain(EMAIL);
      }
    },
  );
});
