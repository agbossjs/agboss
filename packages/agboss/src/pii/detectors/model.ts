import { withSpan } from "../../tracing/internal-spans.js";
import { PiiError } from "../../core/error-families/limit-errors.js";
import { HumanMessage, SystemMessage } from "../../langchain-adapter/messages.js";
import { z } from "zod";
import { recordUsage, type UsageRecord } from "../../finops/usage.js";
import type { ModelBinding } from "../../llm/registry.js";
import { piiDetectionInstructions } from "../../prompts/pii.js";
import { SILENT_LOG, type FrameworkLog } from "../../infrastructure/logger.js";
import { PiiKind } from "../kinds.js";
import { namedPlacesOf, readingsOf } from "../written-text.js";
import type { ModelDetection, ModelFoundRange } from "../runtime-policy.js";
import { chargedCall, reportToFrame } from "../../finops/charged-call.js";

/**
 * A policy's model detection (`model`, #120 AC3): names, street addresses and the other
 * kinds without a format, found by a chat model in free text. The model names each value as it
 * appears; the ranges are where that text occurs. Its usage is recorded under `pii:<policy>`; an
 * answer that is not the JSON asked for fails closed — nothing goes to the model unmasked. A value
 * under a kind of no id is masked all the same (`<pii>`), with a warning (#1301).
 */

/** The log code of a model's answer that names a kind of no id. */
export const UNKNOWN_KIND_CODE = "pii.model-unknown-kind";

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

/**
 * Every occurrence of each found text. A kind of no id is no kind (masked as `<pii>`, said once per
 * answer and kind on the log): the model found a value, and what the policy cannot place is never
 * let through (#1301). A value the text does not hold, however it writes it, is a failure for the same
 * reason (#1774): the model found something, and nobody knows what stays in the text. `undefined` tells it.
 */
function rangesOf(
  text: string,
  answer: z.infer<typeof Answer>,
  warnUnknown: (raw: string) => void,
): ModelFoundRange[] | undefined {
  const warned = new Set<string>();
  const readings = [...readingsOf(text)];
  const found: ModelFoundRange[] = [];
  for (const item of answer.found) {
    if (item.text.trim() === "") continue;
    const kind = PiiKind.fromId(item.kind);
    if (kind === undefined && !warned.has(item.kind)) {
      warned.add(item.kind);
      warnUnknown(item.kind);
    }
    const places = namedPlacesOf(text, readings, item.text);
    if (places.length === 0) return undefined;
    found.push(...places.map((place) => ({ ...place, kind })));
  }
  return found;
}

/** The refusal of a call whose detection answer cannot be used; never what it answered: the error reaches the caller. */
const unusableAnswer = (policy: string, isParsed: boolean, usage: UsageRecord[]): Error =>
  new PiiError.DetectionFailed({
    message: `${policy}: the PII detection model ${
      isParsed ? "named a value that the text does not hold" : "did not answer the JSON asked for"
    }`,
    usage,
  });

/** The model detection of one policy on its binding; `log` hears of a kind of no id. */
export function modelDetectionOf(
  policy: string,
  binding: ModelBinding,
  log: FrameworkLog = SILENT_LOG,
): ModelDetection {
  const caller = `pii:${policy}`;
  const warnUnknown = (raw: string): void => {
    log.warn(
      UNKNOWN_KIND_CODE,
      `PII policy ${policy}: the detection model named the kind ${shownKind(raw)}, which is no PiiKind — its value is masked as <pii>`,
    );
  };
  return async (text, kinds) =>
    // a span of its own (#1611): never the text — its length, the policy and the kinds searched
    withSpan(
      {
        name: `pii-detector:${policy}`,
        operation: "pii-detector",
        kind: "client",
        safeAttributes: {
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
        const spec = { caller, settings: binding.settings, sent: messages, sink: reportToFrame };
        const response = await chargedCall(spec, (callbacks) =>
          binding.model.invoke(messages, { callbacks }),
        );
        const usage: UsageRecord[] = [recordUsage(caller, binding.settings, response)];
        const answer = parsedAnswer(response.content);
        const ranges = answer === undefined ? undefined : rangesOf(text, answer, warnUnknown);
        if (ranges === undefined) throw unusableAnswer(policy, answer !== undefined, usage);
        // counts only: what was found is the text's, and never goes on a span
        span.setOutput({ matchedCount: ranges.length });
        span.setUsage(usage[0] ?? {});
        return { ranges, usage };
      },
    );
}
