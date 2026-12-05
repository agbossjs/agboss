/**
 * #1356 (shard `assembly-rules`): a tool's timeout above its maximum is named by the tool's class and name, a tool
 * with none and a class that is no tool are not, and nothing listed is nothing found.
 */
import { describe, expect, it } from "vitest";
import { toolTimeoutViolations } from "../../src/components/tool-timeout-rules.js";
import { Injectable } from "../../src/components/decorators.js";
import { Text } from "../../src/dto/index.js";
import { Tool } from "../../src/index.js";
import { MAX_TIMEOUT } from "../../src/units/timer-limits.js";
import type { Milliseconds } from "../../src/units/index.js";

class Query {
  @Text()
  value = "";
}

const toolWith = (name: string, timeout?: Milliseconds) => {
  @Tool({
    name,
    description: "d",
    effect: "read-only",
    input: Query,
    output: Query,
    ...(timeout === undefined ? {} : { timeout }),
  })
  class SomeTool {
    execute(): Promise<Query> {
      return Promise.resolve(new Query());
    }
  }
  return SomeTool;
};

@Injectable()
class PlainService {
  readonly fixture = true;
}

describe("#1356: toolTimeoutViolations", () => {
  it("names a timeout above the maximum, by the tool's class and name, and nothing else", () => {
    const slow = toolWith("slow-tool", (MAX_TIMEOUT + 1) as Milliseconds);
    const fine = toolWith("fine-tool", MAX_TIMEOUT);
    const bare = toolWith("bare-tool");
    expect(
      toolTimeoutViolations({
        local: [
          slow,
          fine,
          bare,
          PlainService,
          class Loose {
            readonly loose = true;
          },
        ],
      }),
    ).toEqual([
      {
        code: "limits.timeout-invalid",
        message:
          "SomeTool (slow-tool): timeout is 86400001 ms, above its largest of 1 day (86400000 ms) — a longer timer would fire at once",
        nodes: ["slow-tool"],
      },
    ]);
    expect(toolTimeoutViolations({ local: [] })).toEqual([]);
  });
});
