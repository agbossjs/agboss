import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/index.js";
import { verifyWorkflowRecovery } from "../../../src/testing/chaos/workflow-recovery.js";
import {
  answeredFiles,
  chainedFiles,
  pdfFiles,
  redactedFiles,
  returnedFiles,
  routedFiles,
  transcribedFiles,
} from "./fixtures/chaos-files.application.js";

/** #1871: the files of a recovery run with no test are ones the agents that read them take. */

/** A start whose one seam (a `runOnce`) was held, and which recovered. */
const HELD = { seams: 1, scenarios: 1, violations: [] };

const SEEDS = [1, 2, 3, 4, 5, 6];

describe("the files of a recovery run with no test", () => {
  it.each([
    ["the original", pdfFiles],
    ["its redacted copy, made with no model", redactedFiles],
    ["its transcription, made with no model", transcribedFiles],
    ["one that a model gave", answeredFiles],
    ["one that an agent hands back by its number (#1873)", returnedFiles],
  ])("are of a type the agent takes: %s", async (_, { application, workflow }) => {
    expect(await verifyWorkflowRecovery(application, workflow, 1)).toMatchObject([HELD]);
  });

  it("suit the agent of the route the seed takes, though the two share no type", async () => {
    const { application, workflow } = routedFiles;
    for (const seed of SEEDS)
      expect(await verifyWorkflowRecovery(application, workflow, seed)).toMatchObject([HELD]);
  });

  it("that no one file suits both agents of a way end the run with the refusal", async () => {
    const { application, workflow } = chainedFiles;

    await expect(verifyWorkflowRecovery(application, workflow, 1)).rejects.toThrow(
      StepError.ModelFileLimit,
    );
  });
});
