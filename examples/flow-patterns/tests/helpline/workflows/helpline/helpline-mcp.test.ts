import { expect } from "vitest";
import { callTool, replyWith, testWith } from "@agboss/core/testing";
import { FlowPatternsApplication } from "../../../../src/flow-patterns.application.js";
import { HelplineAgent } from "../../../../src/helpline/agents/helpline/helpline.agent.js";
import { PolicyFilesServer } from "../../../../src/helpline/mcp/policy-files.server.js";
import { ReadPolicyTool } from "../../../../src/helpline/mcp/read-policy.mcp.js";
import { HelplineAnswerWorkflowFinish } from "../../../../src/helpline/workflows/helpline/helpline-answer.workflow-finish.js";
import { HelplineWorkflowStart } from "../../../../src/helpline/workflows/helpline/helpline.workflow-start.js";

/**
 * The helpline's MCP tool: the filesystem server is never started in a test — `mockMcp` answers its
 * tools.
 */

const test = testWith(FlowPatternsApplication, { storage: "listed" });

test("the policy is read through the MCP server's read_text_file", async ({
  app,
  mockModel,
  mockMcp,
}) => {
  const paths: string[] = [];
  mockMcp(PolicyFilesServer).thenReturn({
    read_text_file: ({ path }: { path: string }) => {
      paths.push(path);
      return Promise.resolve({ content: "Returns within 30 days of delivery." });
    },
  });
  mockModel(HelplineAgent).thenReturn(
    callTool(ReadPolicyTool, { topic: "returns" }),
    replyWith("You can return it within 30 days."),
  );

  const result = await app.execute(HelplineWorkflowStart, { text: "c-1: can I return #7?" });

  expect(paths).toHaveLength(1);
  expect(paths[0]).toMatch(/data[/\\]policies[/\\]returns\.md$/u);
  expect(result).toHaveToolCallMatching(ReadPolicyTool, { topic: "returns" });
  expect(result).toFinishWith(HelplineAnswerWorkflowFinish, {
    text: "You can return it within 30 days.",
  });
});
