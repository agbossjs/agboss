import { describe, expect } from "vitest";
import { replyWith, testWith } from "@agboss/core/testing";
import { VendorCheckerAgent } from "../../../../src/vendor/agents/vendor-checker/vendor-checker.agent.js";
import { VendorFinderAgent } from "../../../../src/vendor/agents/vendor-finder/vendor-finder.agent.js";
import { VendorRankerAgent } from "../../../../src/vendor/agents/vendor-ranker/vendor-ranker.agent.js";
import { VendorRankingDto } from "../../../../src/vendor/dto/vendor-ranking.dto.js";
import { VendorDto } from "../../../../src/vendor/dto/vendor.dto.js";
import { FlowPatternsApplication } from "../../../../src/flow-patterns.application.js";
import { VendorCheckWorkflow } from "../../../../src/vendor/workflows/vendor-check/vendor-check.workflow.js";
import { VendorCheckFailedWorkflowFinish } from "../../../../src/vendor/workflows/vendor-check/vendor-check-failed.workflow-finish.js";
import { VendorRankingWorkflowFinish } from "../../../../src/vendor/workflows/vendor-screening/vendor-ranking.workflow-finish.js";
import { VendorRejectedWorkflowFinish } from "../../../../src/vendor/workflows/vendor-check/vendor-rejected.workflow-finish.js";
import { VendorScoredWorkflowFinish } from "../../../../src/vendor/workflows/vendor-check/vendor-scored.workflow-finish.js";
import { VendorScreeningWorkflowStart } from "../../../../src/vendor/workflows/vendor-screening/vendor-screening.workflow-start.js";
import { checker } from "../support/vendor-checker.js";

/** A child workflow per item (#263): each vendor checked in an execution of its own. */

const test = testWith(FlowPatternsApplication, { storage: "listed" });

const vendors = (...names: readonly string[]) =>
  replyWith(
    VendorDto,
    names.map((name) => ({ name })),
  );

describe("a child workflow per vendor", () => {
  test("each vendor its own child; the ranker gets every result, a failed one too", async ({
    app,
    mockModel,
  }) => {
    mockModel(VendorFinderAgent).thenReturn(vendors("Acme", "Globex", "Initech"));
    mockModel(VendorCheckerAgent).respondWith(checker);
    mockModel(VendorRankerAgent).thenReturn(
      replyWith(VendorRankingDto, { order: "Acme", leftOut: "Globex, Initech" }),
    );

    const result = await app.execute(VendorScreeningWorkflowStart, { text: "packaging" });

    expect(result).toFinishWith(VendorRankingWorkflowFinish, {
      order: "Acme",
      leftOut: "Globex, Initech",
    });
    expect(result).toHaveChildExecutions(VendorCheckWorkflow, [
      { item: { name: "Acme" }, finish: VendorScoredWorkflowFinish },
      { item: { name: "Globex" }, finish: VendorCheckFailedWorkflowFinish },
      { item: { name: "Initech" }, finish: VendorRejectedWorkflowFinish },
    ]);
    const ranked = JSON.stringify(mockModel(VendorRankerAgent).requests[0]?.input);
    expect(ranked).toContain("the check failed");
    expect(ranked).toContain("too small");
  });
});
