import { fieldsOf } from "../dto/metadata.js";
import { isDtoOrPlainObject, likeOriginal } from "../dto/plain.js";
import type { DtoClass } from "../dto/types.js";
import {
  AIMessage,
  BaseMessage,
  type ContentBlock,
  type MessageContent,
} from "../langchain-adapter/messages.js";
import { MASK_FAILED } from "./detector-timeout.js";
import { isFrameworkField } from "./framework-fields.js";
import { FreeKeys } from "./free-keys.js";
import { isFileBlock, messageLike } from "./message-mask.js";
import { asRecord } from "./strings.js";
import { errorFieldsOf, errorLike, isBytes, writtenOf } from "./opaque-value.js";

/** A walk over a value: it gives each text to mask, one after the other, takes the masked one back, and ends with the copy. */
export type Walk = Generator<string, unknown, string>;

/** The objects from the top of the value to the place the walk is at. */
type Path = readonly object[];

/** The deepest the walk goes: past it nothing is shown. */
const MAX_DEPTH = 64;
const CIRCULAR = "[Circular]";
const TOO_DEEP = "[too deep]";

/** How many keys found clean are remembered: the names of a project's data are few and come at every event. */
const CLEAN_KEYS = 4096;

/** The names a DTO's class declares: code, not data. */
const declaredOf = (value: object): ReadonlySet<string> => {
  const proto = Object.getPrototypeOf(value) as { readonly constructor?: DtoClass } | null;
  return new Set(
    proto?.constructor === undefined ? [] : fieldsOf(proto.constructor).map(({ name }) => name),
  );
};

/** What `read` gives, or nothing of a value that throws when it is read (a getter, a `toJSON`): its error may hold the value. */
function readOr<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * The observability walk (#120 AC7, review 0.1.4): a copy of a value with every text in it through the mask, wherever the value
 * keeps it — the keys of an object, the fields of a class instance, what an object writes itself as (`toJSON`), the entries of a
 * `Map` and a `Set`, an error's message, stack and cause, a model's messages. What holds data the mask cannot read is a
 * placeholder: bytes their size, a symbol `<symbol>`, a value that throws when read `MASK_FAILED`. The value's shape stays.
 * A number, a boolean, a `Date` and a function are kept.
 */
export class ObservedWalk {
  readonly #clean = new Set<string>();

  /** `shown`: a value as an observer may see it before it is masked (`shownOf`): the walk enters what that does not. */
  constructor(
    private readonly shown: (value: unknown) => unknown,
    /** A model's call of a tool: its arguments with what the tool's input marks `sensitive` masked. */
    private readonly called: (tool: string, args: unknown) => unknown = (_, args) => args,
  ) {}

  *value(value: unknown, path: Path = []): Walk {
    if (typeof value === "string") return yield value;
    if (typeof value === "symbol") return "<symbol>";
    if (typeof value !== "object" || value === null) return value;
    if (path.includes(value)) return CIRCULAR;
    if (path.length > MAX_DEPTH) return TOO_DEEP;
    return yield* this.#object(value, [...path, value]);
  }

  #object(value: object, path: Path): Walk {
    if (Array.isArray(value)) return this.#items(value, path);
    if (BaseMessage.isInstance(value)) return this.#message(value, path);
    if (value instanceof Map) return this.#map(value, path);
    if (value instanceof Set) return this.#set(value, path);
    if (value instanceof Error) return this.#error(value, path);
    return this.#record(value, path);
  }

  *#items(items: readonly unknown[], path: Path): Generator<string, unknown[], string> {
    const masked: unknown[] = [];
    for (const item of items) masked.push(yield* this.value(item, path));
    return masked;
  }

  /** A key through the mask, asked once for one that is clean. */
  *#key(key: string, declared?: ReadonlySet<string>): Generator<string, string, string> {
    if (isFrameworkField(key) || declared?.has(key) === true || this.#clean.has(key)) return key;
    const masked = yield key;
    if (masked === key) {
      if (this.#clean.size >= CLEAN_KEYS) this.#clean.clear();
      this.#clean.add(key);
    }
    return masked;
  }

  *#record(value: object, path: Path): Walk {
    if (value instanceof Date) return value;
    if (isBytes(value)) return `[binary ${String(value.byteLength)} bytes]`;
    const isPlain = isDtoOrPlainObject(value);
    const written = readOr(() => writtenOf(value, isPlain));
    if (written === undefined) return MASK_FAILED;
    // what is no plain data was not entered yet: a file in it shows no bytes, a heavy field its summary
    if (written.as !== undefined) {
      const masked = yield* this.value(this.shown(written.as.value), path);
      return value instanceof RegExp && masked === String(value) ? value : masked;
    }
    const declared = isPlain ? declaredOf(value) : undefined;
    const keys = new FreeKeys();
    const entries: [string, unknown][] = [];
    for (const [key, item] of written.entries) {
      const own = keys.free(yield* this.#key(key, declared));
      entries.push([own, yield* this.value(isPlain ? item : this.shown(item), path)]);
    }
    return likeOriginal(value, Object.fromEntries(entries));
  }

  /** A key of a `Map` or an item of a `Set`: those that became the same text are kept apart. */
  *#member(member: unknown, keys: FreeKeys, path: Path): Walk {
    const masked =
      typeof member === "string"
        ? yield* this.#key(member)
        : yield* this.value(this.shown(member), path);
    return typeof masked === "string" ? keys.free(masked) : masked;
  }

  *#map(value: ReadonlyMap<unknown, unknown>, path: Path): Walk {
    const keys = new FreeKeys();
    const masked = new Map<unknown, unknown>();
    for (const [key, item] of value) {
      const own = yield* this.#member(key, keys, path);
      masked.set(own, yield* this.value(this.shown(item), path));
    }
    return masked;
  }

  *#set(value: ReadonlySet<unknown>, path: Path): Walk {
    const keys = new FreeKeys();
    const masked = new Set<unknown>();
    for (const item of value) masked.add(yield* this.#member(item, keys, path));
    return masked;
  }

  *#error(error: Error, path: Path): Walk {
    const fields = readOr(() => errorFieldsOf(error));
    if (fields === undefined) return MASK_FAILED;
    const keys = new FreeKeys();
    const masked: typeof fields = [];
    for (const { name, value, enumerable } of fields) {
      const own = keys.free(yield* this.#key(name));
      masked.push({ name: own, value: yield* this.value(this.shown(value), path), enumerable });
    }
    return errorLike(error, masked);
  }

  /** A message rebuilt of its kind: its content and its calls' arguments; a file block has no bytes left (#899). */
  *#message(message: BaseMessage, path: Path): Walk {
    const content = yield* this.#content(message.content, path);
    if (!(message instanceof AIMessage)) return messageLike(message, content);
    const calls = [];
    for (const call of message.tool_calls ?? []) {
      const args = yield* this.value(this.shown(this.called(call.name, call.args)), path);
      calls.push({ ...call, args: asRecord(args) });
    }
    return messageLike(message, content, calls);
  }

  *#content(content: MessageContent, path: Path): Generator<string, MessageContent, string> {
    if (typeof content === "string") return yield String(this.shown(content));
    const blocks: ContentBlock[] = [];
    for (const block of content) {
      if (isFileBlock(block)) blocks.push(block);
      else {
        const masked = (yield* this.value(this.shown(block), path)) as ContentBlock;
        blocks.push({ ...masked, type: block.type });
      }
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
