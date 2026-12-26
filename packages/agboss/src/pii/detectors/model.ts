import { withSpan } from "../../tracing/internal-spans.js";
import { PiiError } from "../../core/error-families/limit-errors.js";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from "../../langchain-adapter/messages.js";
import { z } from "zod";
import { totalCost, totalTokens, type UsageRecord } from "../../finops/usage.js";
import type { ModelBinding } from "../../llm/registry.js";
import { PII_VERBATIM_REQUEST, piiDetectionInstructions } from "../../prompts/pii.js";
import { SILENT_LOG, type FrameworkLog } from "../../infrastructure/logger.js";
import { PiiKind } from "../kinds.js";
import { namedPlacesOf, readingsOf } from "../written-text.js";
import type { ModelDetection, ModelFoundRange } from "../runtime-policy.js";
import { currentFrame } from "../../flow/context/frame.js";
import { answeredUsageOf, chargedCall, reportToFrame } from "../../finops/charged-call.js";

/**
 * A policy's model detection (`model`, #120 AC3): names, street addresses and the other
 * kinds without a format, found by a chat model in free text. The model names each value as it
 * appears; the ranges are where that text occurs. Values the text does not hold are asked for once more (`askAgain`). Its usage is recorded under `pii:<policy>`; an
 * answer that is not the JSON asked for fails closed — nothing goes to the model unmasked. A value
 * under a kind of no id is masked all the same (`<pii>`), with a warning (#1301).
 */

/** The log code of a model's answer that names a kind of no id. */
export const UNKNOWN_KIND_CODE = "pii.model-unknown-kind";

/** The log code of a second answer that names no value: what the first one named beyond the text was left out. */
const LEFT_OUT_CODE = "pii.model-values-left-out";

/** A kind's name as the log may show it: a kebab-case word, else not shown (it is the model's text). */
const shownKind = (raw: string): string =>
  /^[a-z][a-z0-9-]{0,39}$/u.test(raw) ? `"${raw}"` : "(not a kind name)";

const Answer = z.object({
  found: z.array(z.object({ kind: z.string(), text: z.string() })),
});

const contentText = (content: unknown): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** The JSON object in the model's answer (code fences and text around it ignored). */
function parsedAnswer(content: unknown): z.infer<typeof Answer> | undefined {
  const text = contentText(content);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    const parsed = Answer.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type FoundValue = z.infer<typeof Answer>["found"][number];

/** Where an answer's values stand in the text, and those it does not hold. */
interface Located {
  /** How many values the answer named. */
  readonly count: number;
  readonly ranges: readonly ModelFoundRange[];
  readonly missing: readonly FoundValue[];
}

/**
 * Every occurrence of each found text. A kind of no id is no kind (masked as `<pii>`, said once per
 * kind on the log): the model found a value, and what the policy cannot place is never
 * let through (#1301). A value the text does not hold, however it writes it, is `missing` for the same
 * reason (#1774): the model found something, and nobody knows what stays in the text.
 */
function locatedIn(
  text: string,
  values: readonly FoundValue[],
  warnUnknown: (raw: string) => void,
): Located {
  const readings = [...readingsOf(text)];
  const ranges: ModelFoundRange[] = [];
  const missing: FoundValue[] = [];
  for (const item of values) {
    if (item.text.trim() === "") continue;
    const kind = PiiKind.fromId(item.kind);
    if (kind === undefined) warnUnknown(item.kind);
    const places = namedPlacesOf(text, readings, item.text);
    if (places.length === 0) missing.push(item);
    ranges.push(...places.map((place) => ({ ...place, kind })));
  }
  return { count: values.length, ranges, missing };
}

/** The refusal of a call whose detection answer cannot be used; never what it answered: the error reaches the caller. */
const unusableAnswer = (policy: string, problem: string, usage: readonly UsageRecord[]): Error =>
  new PiiError.DetectionFailed({
    message: `${policy}: the PII detection model ${problem}`,
    usage: [...usage],
  });

/** What a kind of no id is told with: once each. */
function unknownKindWarning(policy: string, log: FrameworkLog): (raw: string) => void {
  const warned = new Set<string>();
  return (raw) => {
    if (warned.has(raw)) return;
    warned.add(raw);
    log.warn(
      UNKNOWN_KIND_CODE,
      `PII policy ${policy}: the detection model named the kind ${shownKind(raw)}, which is no PiiKind — its value is masked as <pii>`,
    );
  };
}

const summed = (usage: readonly UsageRecord[], count: "inputTokens" | "outputTokens"): number =>
  usage.reduce((sum, record) => sum + record[count], 0);

/** The questions of one detection: the same model, each call metered under `pii:<policy>`. */
class Questions {
  readonly usage: UsageRecord[] = [];
  /** What a call spent that no answer carries: one that failed half way, a provider before a fallback. */
  readonly extra: UsageRecord[] = [];
  readonly #warnUnknown: (raw: string) => void;

  constructor(
    private readonly policy: string,
    private readonly binding: ModelBinding,
    private readonly text: string,
    private readonly log: FrameworkLog,
  ) {
    this.#warnUnknown = unknownKindWarning(policy, log);
  }

  async ask(messages: BaseMessage[]): Promise<Located> {
    const { model, settings } = this.binding;
    const caller = `pii:${this.policy}`;
    const sink = (records: readonly UsageRecord[]): void => {
      this.extra.push(...records);
      reportToFrame(records);
    };
    const spec = { caller, settings, sent: messages, sink };
    const signal = currentFrame()?.execution.signal;
    // no callbacks of the run: what is sent and answered is personal data, and goes on no span of a trace; the detection has its own
    const response = await chargedCall(
      spec,
      (own) =>
        model.invoke(
          messages,
          signal === undefined ? { callbacks: own } : { callbacks: own, signal },
        ),
      [],
    );
    this.usage.push(answeredUsageOf(spec, response));
    const answer = parsedAnswer(response.content);
    if (answer === undefined)
      throw unusableAnswer(this.policy, "did not answer the JSON asked for", this.usage);
    return locatedIn(this.text, answer.found, this.#warnUnknown);
  }

  /** The kinds and the count of what the model took back, never a value. */
  #tellLeftOut(missing: readonly FoundValue[]): void {
    const kinds = [...new Set(missing.map(({ kind }) => shownKind(kind)))].join(", ");
    this.log.warn(
      LEFT_OUT_CODE,
      `PII policy ${this.policy}: asked again, the detection model left out every value the text does not hold (${String(missing.length)}, of the kinds: ${kinds})`,
    );
  }

  /**
   * The values the text does not hold, asked for once more (spec answer on #1774): their exact text, or none. Not asked when the
   * execution ended or the first call used its budget up. What the first call spent is told to the step when no result or error of
   * the policy carries it. A value still not in the text refuses the call.
   */
  async askAgain(messages: BaseMessage[], missing: readonly FoundValue[]): Promise<Located> {
    const again = [
      ...messages,
      new AIMessage(JSON.stringify({ found: missing })),
      new HumanMessage(PII_VERBATIM_REQUEST),
    ];
    try {
      const frame = currentFrame();
      frame?.execution.signal.throwIfAborted();
      const spent = { usd: totalCost(this.usage), tokens: totalTokens(this.usage) };
      const breach = frame?.services.breachIf?.(spent);
      if (breach !== undefined) throw breach;
      const second = await this.ask(again);
      if (second.count === 0) this.#tellLeftOut(missing);
      if (second.missing.length === 0) return second;
      throw unusableAnswer(this.policy, "named a value that the text does not hold", this.usage);
    } catch (error) {
      if (!(error instanceof PiiError.DetectionFailed)) reportToFrame(this.usage);
      throw error;
    }
  }
}

/** The model detection of one policy on its binding; `log` hears of a kind of no id. */
export function modelDetectionOf(
  policy: string,
  binding: ModelBinding,
  log: FrameworkLog = SILENT_LOG,
): ModelDetection {
  return async (text, kinds) =>
    // a span of its own (#1611): never the text — its length, the policy and the kinds searched
    withSpan(
      {
        name: `pii-detector:${policy}`,
        operation: "pii-detector",
        kind: "client",
        safeAttributes: {
          "gen_ai.request.model": binding.settings.model,
          "agboss.pii.policy": policy,
          "agboss.pii.kinds": kinds.map((kind) => kind.id).join(","),
          "agboss.pii.chars": text.length,
        },
      },
      async (span) => {
        const messages = [
          new SystemMessage(piiDetectionInstructions(kinds.map((kind) => kind.id))),
          new HumanMessage({ content: text }),
        ];
        const questions = new Questions(policy, binding, text, log);
        try {
          const { ranges: placed, missing } = await questions.ask(messages);
          const more =
            missing.length === 0 ? [] : (await questions.askAgain(messages, missing)).ranges;
          const ranges = [...placed, ...more];
          // counts only: what was found is the text's, and never goes on a span
          span.setOutput({ matchedCount: ranges.length });
          return { ranges, usage: questions.usage };
        } finally {
          // a detection that refused or failed was paid for too
          const spent = [...questions.usage, ...questions.extra];
          span.setUsage({
            inputTokens: summed(spent, "inputTokens"),
            outputTokens: summed(spent, "outputTokens"),
            costUsd: totalCost(spent),
          });
        }
      },
    );
}
