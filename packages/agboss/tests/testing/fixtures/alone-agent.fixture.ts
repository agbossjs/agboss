import {
  Agent,
  ExecutionContext,
  Injectable,
  InputGuardrail,
  GuardrailVerdict,
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  Tool,
  inline,
  type GuardrailContent,
  type JudgeHandler,
  type JudgeInput,
} from "../../../src/index.js";
import type { OnDestroy, OnInit } from "../../../src/components/container/lifecycle.js";
import { Text } from "../../../src/dto/index.js";

/**
 * #995: agents no workflow names — a structured answer with a tool, a code judge and a model judge,
 * a typed input, an input guardrail — to run in `testAgent` on their own.
 */

export class AloneQueryDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class AloneInfoDto {
  @Text()
  status!: string;
}

export class AloneAnswerDto {
  @Text({ prompt: "the answer" })
  text!: string;
}

/** The lifecycle hooks the order book ran, in order. */
export const lifecycle: string[] = [];

/** What the lookup tool reads orders from: a service a test replaces with `mockService`. */
@Injectable()
export class OrderBook implements OnInit, OnDestroy {
  onInit(): void {
    lifecycle.push("init");
  }

  onDestroy(): void {
    lifecycle.push("destroy");
  }

  find(orderId: string): Promise<string> {
    return Promise.reject(new Error(`the real order book was asked for ${orderId}`));
  }
}

@Tool({
  name: "lookup-tool",
  description: "An order's status",
  input: AloneQueryDto,
  output: AloneInfoDto,
  effect: "read-only",
  deps: [OrderBook, ExecutionContext],
})
export class LookupTool {
  constructor(
    private readonly book: OrderBook,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute({ orderId }: AloneQueryDto): Promise<AloneInfoDto> {
    const status = await this.book.find(orderId);
    return { status: `${status} (${this.executionContext.tenant.tenantId})` };
  }
}

/** A code judge: the answer is never empty. */
@Judge({ name: "not-empty-judge", description: "Not empty", output: AloneAnswerDto })
export class NotEmptyJudge {
  judge({ output }: JudgeInput<AloneAnswerDto>): JudgeVerdict {
    return output.text.trim() === "" ? JudgeVerdict.failed("empty") : JudgeVerdict.passed();
  }
}

/** A model judge: its chat model says "yes" or not. */
@Judge({
  maxModelCalls: 4,
  name: "polite-judge",
  description: "The answer is polite",
  model: "test/judge",
  output: AloneAnswerDto,
  deps: [JudgeChatModel],
})
export class PoliteJudge implements JudgeHandler<AloneAnswerDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<AloneAnswerDto>): Promise<JudgeVerdict> {
    const answer = await this.judgeModel.invoke(`Is this polite? ${output.text}`);
    return answer.trim() === "yes" ? JudgeVerdict.passed() : JudgeVerdict.failed("rude");
  }
}

/** Blocks a message that asks for the secret word. */
@InputGuardrail({ name: "secret-guardrail", description: "No secrets", refusal: "No secrets." })
export class SecretGuardrail {
  check(content: GuardrailContent): GuardrailVerdict {
    return content.text.includes("password")
      ? GuardrailVerdict.blocked()
      : GuardrailVerdict.passed();
  }
}

@Agent({
  name: "alone-agent",
  description: "Answers about an order",
  prompt: inline("Answer about orders. Customer: {{customer}}."),
  promptVariables: { customer: "ACME" },
  model: "test/desk",
  output: AloneAnswerDto,
  tools: [LookupTool],
  judges: [NotEmptyJudge, PoliteJudge],
  executionLimits: { maxRetries: 1 },
})
export class AloneAgent {}

/** A text agent that reads typed input fields. */
@Agent({
  name: "alone-reader-agent",
  description: "Reads an order query",
  prompt: inline("Say what you know of the order."),
  model: "test/desk",
  input: { query: AloneQueryDto },
  guardrails: [SecretGuardrail],
})
export class AloneReaderAgent {}
