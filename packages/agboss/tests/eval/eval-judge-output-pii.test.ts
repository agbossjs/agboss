/**
 * The eval judge reads the stored output (#1301, #1328): a value the application's PII policy hides
 * from models reaches the judge's model as its token, never raw. Its input names no class beside the
 * value: the output is an instance of its class (#1290).
 */
import { afterEach, describe, expect, it } from "vitest";
import { EvalSuite, evalCase, CheckStatus } from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { Judge, JudgeVerdict, type JudgeHandler, type JudgeInput } from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { replyWith } from "../../src/testing/index.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { judgeKeyOf } from "../../src/testing/scripted-gateway.js";
import {
  JudgedDeskAgent,
  JudgedDeskApplication,
  JudgedDeskStart,
  TaskPiiJudge,
} from "../flow/fixtures/eval-pii.fixture.js";

const OUT_EMAIL = "bob.out@example.com";

@EvalSuite({
  name: "output-pii-eval-suite",
  description: "A judged answer with an email in it",
  start: JudgedDeskStart,
  judges: [TaskPiiJudge],
  cases: [
    evalCase({
      name: "email-in-answer",
      tenant: { tenantId: "eval-acme" },
      input: { text: "Hello, I am alice.in@example.com" },
    }),
  ],
})
class OutputPiiEvalSuite {}

const judged: JudgeInput<PlainTextDto>[] = [];

@Judge({ name: "keeping-judge", output: PlainTextDto })
class KeepingJudge implements JudgeHandler<PlainTextDto> {
  judge(input: JudgeInput<PlainTextDto>): JudgeVerdict {
    judged.push(input);
    return JudgeVerdict.passed();
  }
}

@EvalSuite({
  name: "output-class-eval-suite",
  description: "A judge that keeps what it was given",
  start: JudgedDeskStart,
  judges: [KeepingJudge],
  cases: [
    evalCase({
      name: "an-answer",
      tenant: { tenantId: "eval-acme" },
      input: { text: "Hello" },
    }),
  ],
})
class OutputClassEvalSuite {}

let environment: TestEnvironment | undefined;

afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

describe("the eval judge's output", () => {
  it("holds the token of an email, never the email", async () => {
    const env = await TestEnvironment.of(JudgedDeskApplication);
    environment = env;
    env.mockModel(JudgedDeskAgent).thenReturn(replyWith(`Write to ${OUT_EMAIL}.`));
    const key = judgeKeyOf("task-pii-judge");
    env.book.name(key, TaskPiiJudge.name);
    const script = env.book.scriptOf(key);
    script.thenReturn(replyWith('{"passed":true,"reason":""}'));

    const report = await runSuiteOn(await env.newApp(), OutputPiiEvalSuite, { runs: 1 });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.checks.map((check) => check.status)).toContain(CheckStatus.Passed);
    const sent = JSON.stringify(script.requests);
    expect(sent).not.toContain("alice.in");
    expect(sent).not.toContain("bob.out");
    expect(sent).toMatch(/u003cemail:[0-9a-f]{16}>/u);
  });

  it("#1290: is an instance of its class, and the input has no variant", async () => {
    const env = await TestEnvironment.of(JudgedDeskApplication);
    environment = env;
    env.mockModel(JudgedDeskAgent).thenReturn(replyWith("Hello yourself."));

    await runSuiteOn(await env.newApp(), OutputClassEvalSuite, { runs: 1 });

    expect(judged).toHaveLength(1);
    expect(judged[0]?.output).toBeInstanceOf(PlainTextDto);
    expect(judged[0]?.output.text).toBe("Hello yourself.");
    expect(judged[0]).not.toHaveProperty("variant");
  });
});
