/** #1619: what a failed MCP call's error says, and to whom. */
import { describe, expect, it } from "vitest";
import { McpError } from "../../../src/core/error-families/remote-errors.js";
import {
  callFailureOf,
  HAS_RUN,
  MAY_HAVE_RUN,
  McpArgumentsRefused,
  McpCallRefused,
} from "../../../src/tools/mcp/call-failure.js";
import { ToolTimeoutError } from "../../../src/tools/index.js";
import { ms } from "../../../src/units/index.js";

const live = new AbortController().signal;

describe("#1619: the failure of an MCP call", () => {
  it("may have run: the fixed sentence, nothing of the answer, no proof", () => {
    const failure = callFailureOf(new Error("401 for bob@example.com"), live, false);

    expect(failure).toBeInstanceOf(McpError.Unavailable);
    expect(failure).toMatchObject({ message: MAY_HAVE_RUN });
    expect((failure as Error).cause).toBeUndefined();
    expect(failure).not.toHaveProperty("isNotExecuted");
  });

  it("certainly did not run: the server's words, for the model to correct its arguments", () => {
    const refused = new Error("MCP error -32602: text is required");

    const failure = callFailureOf(refused, live, true);

    expect(failure).toBeInstanceOf(McpCallRefused);
    expect(failure).toMatchObject({ message: refused.message, cause: refused });
    expect(callFailureOf("a text", live, true)).toMatchObject({ message: "a text" });
  });

  it("an abort's reason and the framework's own errors pass as they are", () => {
    const timeout = new ToolTimeoutError({ timeout: ms(5) });
    const lost = new Error("lease lost");

    expect(callFailureOf(timeout, live, false)).toBe(timeout);
    // the proof of another call, made on the way to this one, is not this one's
    const elsewhere = new McpError.Unavailable({ isNotExecuted: true });
    expect(callFailureOf(elsewhere, live, false)).toMatchObject({ message: MAY_HAVE_RUN });
    expect(callFailureOf(elsewhere, live, false)).not.toHaveProperty("isNotExecuted", true);
    expect(callFailureOf(elsewhere, live, true)).toBe(elsewhere);
    expect(callFailureOf(new Error("aborted"), AbortSignal.abort(lost), true)).toBe(lost);
  });

  it("exposes error names, semicolon-joined differences, and HAS_RUN message", () => {
    expect(HAS_RUN).toBe(
      "the MCP server's tool has run, but its answer does not fit the output declared for it: what the call did stands, so it must not be made again for the answer",
    );
    expect(new McpCallRefused("x").name).toBe("McpCallRefused");
    const argErr = new McpArgumentsRefused("srv.t", ["a", "b"]);
    expect(argErr.name).toBe("McpArgumentsRefused");
    expect(argErr.message).toContain("a; b");
  });
});
