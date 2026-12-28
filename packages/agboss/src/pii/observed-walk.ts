import { fieldsOf } from "../dto/metadata.js";
import { isDtoOrPlainObject, likeOriginal } from "../dto/plain.js";
import type { DtoClass } from "../dto/types.js";
import {
  AIMessage,
  BaseMessage,
  type ContentBlock,
  type MessageContent,
} from "../langchain-adapter/messages.js";
import type { Reading } from "../dto/observer-reading.js";
import { isFrameworkField } from "./framework-fields.js";
import { FreeKeys } from "./free-keys.js";
import { isFileBlock, messageLike, withoutFileBytes } from "./message-mask.js";
import { asRecord } from "./strings.js";
import {
  errorFieldsOf,
  errorLike,
  isBytes,
  statusFieldsOf,
  withFields,
  writtenOf,
  type OwnField,
} from "./opaque-value.js";

/** A walk over a value: it gives each text to mask, one after the other, takes the masked one back, and ends with the copy. */
export type Walk = Generator<string, unknown, string>;

/** How many keys found clean are remembered: the names of a project's data are few and come at every event. */
const CLEAN_KEYS = 4096;

const isContentBlock = (value: unknown): value is ContentBlock =>
  typeof value === "object" &&
  // Stryker disable next-line ConditionalExpression: { ...null, type } equals { type }
  value !== null;

/** The names a DTO's class declares: code, not data. */
const declaredOf = (value: object): ReadonlySet<string> => {
  const proto = Object.getPrototypeOf(value) as { readonly constructor?: DtoClass } | null;
  return new Set(
    proto?.constructor === undefined ? [] : fieldsOf(proto.constructor).map(({ name }) => name),
  );
};

/**
 * The observability walk (#120 AC7, review 0.1.4): a copy of a value with every text in it through the mask, wherever the value
 * keeps it — the keys of an object, the fields of a class instance, what an object writes itself as (`toJSON`), the entries of a
 * `Map` and a `Set`, an error's message, stack and cause, a model's messages. What holds data the mask cannot read is a
 * placeholder: bytes their size, a symbol `<symbol>`, a function `[function]`, a value that throws when read `MASK_FAILED`. The value's
 * shape stays. A number, a boolean and a `Date` are kept. One walk reads one value (`reading`).
 */
export class ObservedWalk {
  /**
   * `shown`: a value as an observer may see it before it is masked (`shownOf`): the walk enters what that does not. `clean`: the keys
   * found clean, remembered from walk to walk.
   */
  constructor(
    private readonly shown: (value: unknown) => unknown,
    private readonly reading: Reading,
    private readonly clean: Set<string>,
    /** A model's call of a tool: its arguments with what the tool's input marks `sensitive` masked. */
    private readonly called: (tool: string, args: unknown) => unknown = (_, args) => args,
  ) {}

  *value(value: unknown): Walk {
    if (typeof value === "string") return yield value;
    if (typeof value === "symbol") return "<symbol>";
    // its own fields are data, and so may be what it holds
    if (typeof value === "function") return "[function]";
    if (typeof value !== "object" || value === null) return value;
    return yield* this.reading.walk(value, () => this.#object(value));
  }

  #object(value: object): Walk {
    if (Array.isArray(value)) return this.#items(value);
    if (BaseMessage.isInstance(value)) return this.#message(value);
    if (value instanceof Map) return this.#map(value);
    if (value instanceof Set) return this.#set(value);
    if (value instanceof Error) return this.#error(value);
    return this.#record(value);
  }

  *#items(items: readonly unknown[]): Generator<string, unknown[], string> {
    const masked: unknown[] = [];
    for (const item of items) masked.push(yield* this.value(item));
    return masked;
  }

  /** A key through the mask, asked once for one that is clean. */
  *#key(key: string, declared?: ReadonlySet<string>): Generator<string, string, string> {
    if (isFrameworkField(key) || declared?.has(key) === true || this.clean.has(key)) return key;
    const masked = yield key;
    if (masked === key) {
      if (this.clean.size >= CLEAN_KEYS) this.clean.clear();
      this.clean.add(key);
    }
    return masked;
  }

  *#record(value: object): Walk {
    if (value instanceof Date) return value;
    if (isBytes(value)) return `[binary ${String(value.byteLength)} bytes]`;
    const isPlain = isDtoOrPlainObject(value);
    const written = writtenOf(value, isPlain);
    // what is no plain data was not entered yet: a file in it shows no bytes, a heavy field its summary
    if (written.as !== undefined) {
      const masked = yield* this.value(this.shown(written.as.value));
      return value instanceof RegExp && masked === String(value) ? value : masked;
    }
    const declared = isPlain ? declaredOf(value) : undefined;
    const keys = new FreeKeys();
    const entries: [string, unknown][] = [];
    for (const [key, item] of written.entries) {
      const own = keys.free(yield* this.#key(key, declared));
      entries.push([own, yield* this.value(isPlain ? item : this.shown(item))]);
    }
    const copy = likeOriginal(value, Object.fromEntries(entries));
    return isPlain ? copy : withFields(copy, yield* this.#fields(statusFieldsOf(value)));
  }

  /** A key of a `Map` or an item of a `Set`: those that became the same text are kept apart. */
  *#member(member: unknown, keys: FreeKeys): Walk {
    const masked =
      typeof member === "string" ? yield* this.#key(member) : yield* this.value(this.shown(member));
    return typeof masked === "string" ? keys.free(masked) : masked;
  }

  *#map(value: ReadonlyMap<unknown, unknown>): Walk {
    const keys = new FreeKeys();
    const masked = new Map<unknown, unknown>();
    for (const [key, item] of value) {
      const own = yield* this.#member(key, keys);
      masked.set(own, yield* this.value(this.shown(item)));
    }
    return masked;
  }

  *#set(value: ReadonlySet<unknown>): Walk {
    const keys = new FreeKeys();
    const masked = new Set<unknown>();
    for (const item of value) masked.add(yield* this.#member(item, keys));
    return masked;
  }

  *#error(error: Error): Walk {
    return errorLike(error, yield* this.#fields(errorFieldsOf(error)));
  }

  *#fields(fields: readonly OwnField[]): Generator<string, OwnField[], string> {
    const keys = new FreeKeys();
    const masked: OwnField[] = [];
    for (const { name, value, enumerable } of fields) {
      const own = keys.free(yield* this.#key(name));
      masked.push({ name: own, value: yield* this.value(this.shown(value)), enumerable });
    }
    return masked;
  }

  /** A message rebuilt of its kind: its content and its calls' arguments; a file block has no bytes left (#899). */
  *#message(message: BaseMessage): Walk {
    const content = yield* this.#content(message.content);
    if (!(message instanceof AIMessage)) return messageLike(message, content);
    const calls = [];
    for (const call of message.tool_calls ?? []) {
      const args = yield* this.value(this.shown(this.called(call.name, call.args)));
      calls.push({ ...call, args: asRecord(args) });
    }
    return messageLike(message, content, calls);
  }

  *#content(content: MessageContent): Generator<string, MessageContent, string> {
    if (typeof content === "string") return yield String(this.shown(content));
    const blocks: ContentBlock[] = [];
    for (const block of content) {
      const shown = this.shown(isFileBlock(block) ? withoutFileBytes(block) : block);
      const masked = yield* this.value(shown);
      blocks.push(isContentBlock(masked) ? { ...masked, type: block.type } : { type: block.type });
    }
    return blocks;
  }
}

/** The end of a walk whose texts are masked at once. */
export function walkedNow(walk: Walk, mask: (text: string) => string): unknown {
  let step = walk.next();
  while (step.done !== true) step = walk.next(mask(step.value));
  return step.value;
}

/** The end of a walk whose texts are masked one after the other (a detector may wait). */
export async function walkedLater(
  walk: Walk,
  mask: (text: string) => Promise<string>,
): Promise<unknown> {
  let step = walk.next();
  while (step.done !== true) step = walk.next(await mask(step.value));
  return step.value;
}
