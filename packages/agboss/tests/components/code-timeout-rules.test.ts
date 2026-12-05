/**
 * #1462, decision 83: the user code outside the flow's nodes — a code `@Judge`, a code guardrail, a
 * `@ChannelSelector` and a `@ToolApproval` / `@ExternalTask` with an async hook — takes `defaults.actions.timeout`
 * (`[limits.timeout-required]`); a declarative judge, a model guardrail and a target with no hook need none; the
 * cascade's own value must be a duration (`[limits.timeout-invalid]`). The shard `assembly-bounds` mutates the rule.
 */
import { describe, expect, it } from "vitest";
import { codeTimeoutViolations } from "../../src/components/code-timeout-rules.js";
import type { Class } from "../../src/components/injection.js";
import {
  ChannelSelector,
  ExternalTask,
  Judge,
  PauseRespondent,
  ToolApproval,
} from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { days, hours, seconds, type Milliseconds } from "../../src/units/index.js";
import { PurchaseQuestionDto, SpendingLimitAnswerDto } from "../flow/fixtures/questions.fixture.js";
import {
  CardNumberGuardrail,
  PromptInjectionGuardrail,
} from "../guardrails/code-guardrails.fixture.js";

const untypedTask = ExternalTask as (options: object) => (cls: Class) => Class;
const untypedApproval = ToolApproval as (options: object) => (cls: Class) => Class;
const untypedSelector = ChannelSelector as (options: object) => (cls: Class) => Class;

@Judge({ name: "code-judge", output: PlainTextDto })
class CodeJudge {
  judge(): never {
    throw new Error("unused");
  }
}

@Judge({ name: "declared-judge", output: PlainTextDto, prompt: "p", model: "m" } as never)
class DeclaredJudge {}

const message = (what: string, name: string, cls: string, own = true): string =>
  `${cls} (${name}) (${what}) has no timeout — ${own ? "set its own timeout, or " : ""}` +
  "@Workflow({ defaults: { actions: { timeout: seconds(30) } } }) or " +
  "@Application({ defaults: { actions: { timeout: seconds(30) } } }) bounds it, with no built-in default";

const target = (): Class =>
  untypedTask({
    name: "hooked-external-task",
    description: "d",
    respondent: PauseRespondent.Owner,
    timeout: days(1),
    input: PurchaseQuestionDto,
    output: SpendingLimitAnswerDto,
  })(
    class HookedTask {
      assign(): string[] {
        return [];
      }
    },
  );

describe("#1462: codeTimeoutViolations", () => {
  it("names a code judge and a code guardrail with no cascade, once each, and no model one", () => {
    const found = codeTimeoutViolations(
      [CodeJudge, CodeJudge, CardNumberGuardrail, PromptInjectionGuardrail, DeclaredJudge],
      undefined,
    );

    expect(found.map(({ code, message: text, nodes }) => ({ code, text, nodes }))).toEqual([
      {
        code: "limits.timeout-required",
        text: message("code @Judge", "code-judge", "CodeJudge"),
        nodes: ["code-judge"],
      },
      {
        code: "limits.timeout-required",
        text: message("code guardrail", "card-number-guardrail", "CardNumberGuardrail"),
        nodes: ["card-number-guardrail"],
      },
    ]);
  });

  it("names a channel selector and the hooks of an external task and of a tool approval", () => {
    const task = target();
    const approval = untypedApproval({
      name: "hooked-tool-approval",
      description: "d",
      respondent: PauseRespondent.Owner,
      timeout: days(1),
    })(
      class HookedApproval {
        permitAnswer(): boolean {
          return true;
        }
      },
    );
    const quiet = untypedApproval({
      name: "quiet-tool-approval",
      description: "d",
      respondent: PauseRespondent.Owner,
      timeout: days(1),
    })(
      class QuietApproval {
        readonly mark = "quiet";
      },
    );
    const selector = untypedSelector({ name: "pick-channel-selector", target: task })(
      class Picker {
        selectChannel(): string {
          return "unused";
        }
      },
    );

    const found = codeTimeoutViolations([task, approval, quiet, selector], undefined);

    expect(found.map(({ message: text }) => text)).toEqual([
      message("@ExternalTask hooks", "hooked-external-task", "HookedTask", false),
      message("@ToolApproval hooks", "hooked-tool-approval", "HookedApproval", false),
      message("@ChannelSelector", "pick-channel-selector", "Picker"),
    ]);
  });

  it("asks nothing once the cascade gives a timeout, and refuses a cascade value that is no duration", () => {
    expect(codeTimeoutViolations([CodeJudge], seconds(30))).toEqual([]);
    expect(codeTimeoutViolations([CodeJudge], hours(48)).map(({ code }) => code)).toEqual([
      "limits.timeout-invalid",
    ]);
    expect(codeTimeoutViolations([CodeJudge], 0).map(({ code }) => code)).toEqual([
      "limits.timeout-invalid",
    ]);
  });

  it("takes the component's own timeout for the cascade's, and refuses an own value that is no duration", () => {
    @Judge({ name: "own-judge", output: PlainTextDto, timeout: seconds(5) })
    class OwnJudge {
      judge(): never {
        throw new Error("unused");
      }
    }
    @Judge({ name: "bad-judge", output: PlainTextDto, timeout: 0 as Milliseconds })
    class BadJudge {
      judge(): never {
        throw new Error("unused");
      }
    }

    expect(codeTimeoutViolations([OwnJudge], undefined)).toEqual([]);
    expect(
      codeTimeoutViolations([BadJudge], seconds(30)).map(({ code, nodes }) => ({ code, nodes })),
    ).toEqual([{ code: "limits.timeout-invalid", nodes: ["bad-judge"] }]);
  });

  it("lists nothing for no components", () => {
    expect(codeTimeoutViolations([], undefined)).toEqual([]);
  });
});
