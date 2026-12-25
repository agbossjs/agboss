import { PiiError } from "../../core/error-families/guardrail-errors.js";
import type { BaseMessage } from "../../langchain-adapter/messages.js";
import type { UsageRecord } from "../../finops/usage.js";
import { keepingIn } from "../../finops/open-calls.js";
import type { DecisionRequest, DecisionQuestions } from "../../llm/decisions.js";
import { KeySurrogates } from "../../pii/key-surrogates.js";
import type { PiiFinding } from "../../pii/masking.js";
import { maskedMessageOf, messageWithKeys } from "../../pii/message-mask.js";
import { freeKeysOf } from "../../pii/object-keys.js";
import { assertMaskable, isImagePart, isMediaPart } from "../../pii/decision-media-guard.js";
import { policiesOfReading, type ModelReadingMask } from "../../pii/model-boundary.js";
import { mappedStringsAsync } from "../../pii/strings.js";
import { revealedText, type PiiTokenMap } from "../../pii/tokens.js";

/**
 * A model judge's calls read as its agent's model reads (#708): what the judge sends — a text, chat
 * messages, a decision's state and questions — through the agent's PII policies, and a chat reply
 * revealed before the judge's code reads it, so the judge sees real values and its model none.
 */

/** The names no schema at hand declares: every key of a judge's request is searched. */
const NO_NAMES: ReadonlySet<string> = new Set();

/** One judge's reading: each text masked as it is sent, the tokens met, what masking cost. */
export class JudgeReading {
  readonly tokens: Record<string, string> = {};
  readonly usage: UsageRecord[] = [];
  /** Where each text's cost goes as it is paid, while a request is read `into` it: a run may end between two texts. */
  #keep: ((records: readonly UsageRecord[]) => void) | undefined;
  /** The keys of a request already read and found clean: each distinct key is searched once. */
  readonly #cleanKeys = new Set<string>();

  /** The surrogates of the keys met so far, as in the agent's own requests. */
  readonly #surrogates: Record<string, string> = {};

  constructor(private readonly mask: ModelReadingMask) {}

  readonly text = async (text: string): Promise<string> => {
    const read = await this.mask([text]);
    Object.assign(this.tokens, read.tokens);
    this.#paid(read.usage);
    return read.texts[0] ?? text;
  };

  /**
   * `read` (a request read through this reading), what it cost added to `spent` whatever becomes of it: the caller
   * wraps a refusal as a cause, where nobody counts what the refusal itself carries.
   */
  async into<T>(spent: UsageRecord[], read: () => Promise<T>): Promise<T> {
    this.#keep = keepingIn(spent);
    try {
      return await read();
    } catch (error) {
      if (error instanceof PiiError) this.#paid(error.usage);
      throw error;
    }
  }

  #paid(records: readonly UsageRecord[]): void {
    this.usage.push(...records);
    this.#keep?.(records);
  }

  /** A chat call's input as the model reads it. */
  async input(input: string | readonly BaseMessage[]): Promise<string | BaseMessage[]> {
    if (typeof input === "string") return this.text(input);
    const messages = [];
    for (const message of input) {
      const shown = await messageWithKeys(message, (value) => this.#withKeys(value));
      messages.push(await maskedMessageOf(shown, this.text));
    }
    return messages;
  }

  /** An object of a chat message with a surrogate for each key that holds a value; a block rule refuses the call. */
  async #withKeys(value: unknown): Promise<unknown> {
    const set = policiesOfReading(this.mask);
    if (set === undefined) {
      for (const key of freeKeysOf(value, NO_NAMES)) await this.#assertCleanKey(key);
      return value;
    }
    const blocked: PiiFinding[] = [];
    const { tokens, usage } = this;
    const results = { tokens, usage, blocked, cached: this.#surrogates };
    const shown = await new KeySurrogates(set, results, {}).shown(value);
    // what the search cost is in `usage` already
    const refused = await set.refusalError(blocked, []);
    if (refused !== undefined) throw refused;
    return shown;
  }

  /**
   * A decision's request as the model reads it, as plain data (a class instance is read by its
   * fields, never passed through): every string masked but the data of a real image part — an
   * `image_url` part whose whole url is a base64 image data URL (no prefix exempts a text). A key
   * is never masked — a masked key could merge with another and lose a value, or no longer name
   * the question its answer comes back under —: one the policies would change refuses the call
   * (`PiiError.Refused`, #1707).
   * Any other media part cannot be masked: refused before the call unless its payload is in
   * `allowed` (the pieces of files a file view let through, #1703).
   */
  async request<Q extends DecisionQuestions>(
    request: DecisionRequest<Q>,
    allowed: ReadonlySet<string> = new Set(),
  ): Promise<DecisionRequest<Q>> {
    const plain: unknown = JSON.parse(JSON.stringify(request));
    assertMaskable(plain, allowed);
    return (await this.#read(plain)) as DecisionRequest<Q>;
  }

  async #read(value: unknown): Promise<unknown> {
    if (isImagePart(value)) return value;
    if (isMediaPart(value)) return this.#mediaPart(value);
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) items.push(await this.#read(item));
      return items;
    }
    if (typeof value === "object" && value !== null) {
      const entries: [string, unknown][] = [];
      for (const [key, item] of Object.entries(value)) {
        await this.#assertCleanKey(key);
        entries.push([key, await this.#read(item)]);
      }
      return Object.fromEntries(entries);
    }
    return mappedStringsAsync(value, this.text);
  }

  /** Refuses a key the policies would mask: it goes as it is, or the call does not go. */
  async #assertCleanKey(key: string): Promise<void> {
    if (this.#cleanKeys.has(key)) return;
    if ((await this.text(key)) !== key) {
      // never the key itself: it holds the value; what the search cost is in `usage` already
      throw new PiiError.Refused({
        piiKind: "decision-key",
        refusal:
          "a key of the request holds a value its PII policies mask; keys are never masked, so the call is refused",
        usage: [],
      });
    }
    this.#cleanKeys.add(key);
  }

  /**
   * A media part that passed `assertMaskable`: its bytes go as they are (PII never reads bytes), a file's
   * name is masked like any text the model reads — the way a guardrail's file names are (#899 §8).
   */
  async #mediaPart(part: unknown): Promise<unknown> {
    const file = (
      part as { readonly file?: { readonly file_data: string; readonly filename: string } }
    ).file;
    if (file === undefined) return part;
    return {
      type: "file",
      file: { file_data: file.file_data, filename: await this.text(file.filename) },
    };
  }

  /** The model's reply with the tokens it was shown back to their values. */
  revealed(reply: string, known: PiiTokenMap = {}): string {
    return revealedText(reply, { ...known, ...this.tokens }).text;
  }
}
