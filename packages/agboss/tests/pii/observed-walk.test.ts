/** Review 0.1.4: what an observer, a trace and a record show of a value holds no personal data, wherever the value keeps it. */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observerReading } from "../../src/dto/observer-reading.js";
import { observabilityMaskOf, type ObservabilityMask } from "../../src/pii/observability-mask.js";
import { ObservedWalk, walkedNow } from "../../src/pii/observed-walk.js";
import {
  errorFieldsOf,
  statusFieldsOf,
  withFields,
  writtenOf,
} from "../../src/pii/opaque-value.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { validate } from "../../src/dto/schema.js";
import { policySetOf } from "./policy-set.helpers.js";
import { asFixture } from "../helpers/as-fixture.js";

const EMAIL = "alice@example.com";
const OTHER = "bob@example.com";

@PiiPolicy({ name: "mail-pii-policy", rules: [PiiKind.Email.mask()] })
class MailPiiPolicy {}

/** What the project's detector was asked; it finds the word "Alice". */
const asked: string[] = [];

@PiiPolicy({ name: "person-pii-policy", action: PiiAction.mask() })
class PersonPiiPolicy implements PiiPolicyHandler {
  findMatches(text: string): Promise<readonly PiiMatch[]> {
    asked.push(text);
    const start = text.indexOf("Alice");
    return Promise.resolve(start < 0 ? [] : [{ start, end: start + 5 }]);
  }
}

@PiiPolicy({ name: "broken-pii-policy", action: PiiAction.mask() })
class BrokenPiiPolicy implements PiiPolicyHandler {
  findMatches(): Promise<readonly PiiMatch[]> {
    return Promise.reject(new Error("down"));
  }
}

const mail = observabilityMaskOf(policySetOf(MailPiiPolicy));
const now = (mask: ObservabilityMask, data: unknown): unknown => mask.valueNow?.(data);

/** Both ways a value is masked: they show the same. */
const ways: readonly (readonly [string, (data: unknown) => Promise<unknown>])[] = [
  ["value", (data) => mail.value(data)],
  ["valueNow", (data) => Promise.resolve(now(mail, data))],
];

class Contact {
  constructor(
    readonly address: string,
    readonly at = new Date(0),
  ) {}
  greeting(): string {
    return `to ${this.address}`;
  }
}

class Sealed {
  readonly #address = EMAIL;
  toJSON(): unknown {
    return { address: this.#address };
  }
}

class RefusedError extends Error {
  readonly #detail: string;
  constructor(
    message: string,
    readonly recipient: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RefusedError";
    this.#detail = `detail of ${recipient}`;
  }
  get detail(): string {
    return this.#detail;
  }
}

class CardDto {
  @Text()
  owner!: string;
}

describe.each(ways)("%s masks a value wherever it is kept", (_way, shown) => {
  it("an object's keys, at any depth; keys that become the same are kept apart", async () => {
    expect(await shown({ byMail: { [EMAIL]: 1, [OTHER]: 2, plain: 3 } })).toEqual({
      byMail: { "<email>": 1, "<email>#2": 2, plain: 3 },
    });
  });

  it("a class instance's fields; it stays of its class", async () => {
    const contact = (await shown({ contact: new Contact(EMAIL) })) as { contact: Contact };
    expect(contact.contact).toBeInstanceOf(Contact);
    expect(contact.contact.greeting()).toBe("to <email>");
    expect(contact.contact.at).toEqual(new Date(0));
  });

  it("what an object writes itself as (`toJSON`), its private state included", async () => {
    expect(JSON.stringify(await shown([new Sealed(), new URL(`https://x.io/?to=${EMAIL}`)]))).toBe(
      '[{"address":"<email>"},"https://x.io/?to=<email>"]',
    );
    const own = { id: 1, toJSON: () => ({ address: EMAIL }) };
    expect(JSON.stringify(await shown(own))).toBe('{"address":"<email>"}');
  });

  it("a Map and a Set stay such, their keys and items masked, none of them lost", async () => {
    const map = new Map<unknown, unknown>([
      [EMAIL, { to: OTHER }],
      [OTHER, 2],
      [3, new Set([EMAIL])],
    ]);
    expect(await shown(map)).toEqual(
      new Map<unknown, unknown>([
        ["<email>", { to: "<email>" }],
        ["<email>#2", 2],
        [3, new Set(["<email>"])],
      ]),
    );
    expect(await shown(new Set([EMAIL, OTHER, 5]))).toEqual(new Set(["<email>", "<email>#2", 5]));
  });

  it("bytes are shown as their size", async () => {
    const bytes = Buffer.from(EMAIL);
    expect(await shown({ a: bytes, b: new Uint8Array(3), c: new ArrayBuffer(4) })).toEqual({
      a: `[binary ${String(bytes.byteLength)} bytes]`,
      b: "[binary 3 bytes]",
      c: "[binary 4 bytes]",
    });
  });

  it("an error keeps its class; its message, stack, cause, fields and getters are masked", async () => {
    const error = new RefusedError(`no ${EMAIL}`, EMAIL, { cause: new Error(`from ${OTHER}`) });
    const masked = (await shown({ error })) as { error: RefusedError };
    expect(masked.error).toBeInstanceOf(RefusedError);
    expect(masked.error).not.toBe(error);
    expect(masked.error.message).toBe("no <email>");
    expect(masked.error.name).toBe("RefusedError");
    expect(masked.error.recipient).toBe("<email>");
    expect(masked.error.detail).toBe("detail of <email>");
    expect(masked.error.stack).toContain("no <email>");
    expect(masked.error.stack).not.toContain(EMAIL);
    expect((masked.error.cause as Error).message).toBe("from <email>");
    expect(Object.keys(masked.error)).toEqual(Object.keys(error));
    expect(error.message).toBe(`no ${EMAIL}`);
  });

  it("an error of errors, and one of the platform whose message is a getter", async () => {
    const all = new AggregateError([new Error(EMAIL)], "several");
    expect((((await shown(all)) as AggregateError).errors[0] as Error).message).toBe("<email>");
    const platform = (await shown(new DOMException(EMAIL, "AbortError"))) as DOMException;
    expect([platform.message, platform.name]).toEqual(["<email>", "AbortError"]);
  });

  it("a text object, a pattern and a symbol", async () => {
    expect(await shown([Object(EMAIL), /a+/, new RegExp(EMAIL), Symbol(EMAIL)])).toEqual([
      "<email>",
      /a+/,
      "/<email>/",
      "<symbol>",
    ]);
  });

  it("a cycle through instances ends, and a value that cannot be read is not shown", async () => {
    const holder = { map: new Map<string, unknown>() };
    holder.map.set("self", holder.map);
    expect(await shown(holder)).toEqual({ map: new Map([["self", "[Circular]"]]) });
    class Unreadable {
      toJSON(): never {
        throw new Error(EMAIL);
      }
    }
    expect(await shown([new Unreadable()])).toEqual([MASK_FAILED]);
    let deep: unknown = EMAIL;
    for (let level = 0; level < 100; level += 1) deep = new Map([["next", deep]]);
    let at = await shown(deep);
    while (at instanceof Map) at = at.get("next");
    expect(at).toBe("[too deep]");
  });

  it("a file inside an instance or a Map shows no bytes", async () => {
    const file = { mediaType: "text/plain", inline: "c2VjcmV0" };
    const text = JSON.stringify([
      await shown(new Contact(file as never)),
      [...((await shown(new Map([["file", file]]))) as Map<string, unknown>)],
    ]);
    expect(text).not.toContain("c2VjcmV0");
    expect(text).toContain("text/plain");
  });

  it("many keys that become the same are told apart in one pass", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, at) => [`u${String(at)}@example.com`, at]),
    );
    const masked = (await shown(many)) as Record<string, number>;
    expect(Object.keys(masked)).toHaveLength(20_000);
    expect(masked["<email>#20000"]).toBe(19_999);
  });
});

describe("a model call's messages", () => {
  it("their calls' arguments are masked by key too; they stay messages", async () => {
    const call = { id: "c1", name: "send", args: { [EMAIL]: { to: EMAIL } } };
    const [question, move] = (await mail.value([
      new HumanMessage({ content: [{ type: "text", text: EMAIL, note: EMAIL }] }),
      new AIMessage({ content: EMAIL, tool_calls: [call] }),
    ])) as [HumanMessage, AIMessage];
    expect(question).toBeInstanceOf(HumanMessage);
    expect(question.content).toEqual([{ type: "text", text: "<email>", note: "<email>" }]);
    expect(move.content).toBe("<email>");
    expect(move.tool_calls?.[0]).toMatchObject({
      id: "c1",
      name: "send",
      args: { "<email>": { to: "<email>" } },
    });
  });

  it("masked at once they are written with nothing clear", () => {
    expect(JSON.stringify(now(mail, [new HumanMessage(EMAIL)]))).not.toContain(EMAIL);
  });
});

describe("a trace's JSON", () => {
  it("masks its keys", async () => {
    expect(await mail.traceData(JSON.stringify({ [EMAIL]: EMAIL }))).toBe('{"<email>":"<email>"}');
  });
});

describe("a project's detector", () => {
  it("reads a key once, and never a field name of the framework or of a DTO", async () => {
    asked.length = 0;
    const mask = observabilityMaskOf(policySetOf(PersonPiiPolicy));
    const data = { executionId: "e1", output: { "Alice's": 1, city: 2 } };
    expect(await mask.value(data)).toEqual({
      executionId: "e1",
      output: { "<person>'s": 1, city: 2 },
    });
    await mask.value(data);
    await mask.value(validate(CardDto, { owner: "x" }));
    expect(asked.filter((text) => text === "city")).toHaveLength(1);
    expect(asked).not.toContain("executionId");
    expect(asked).not.toContain("output");
    expect(asked).not.toContain("owner");
  });

  it("that fails leaves the framework's and a DTO's fields where they are, and no other key clear", async () => {
    const mask = observabilityMaskOf(policySetOf(BrokenPiiPolicy));
    expect(
      await mask.value({ executionId: "e1", output: validate(CardDto, { owner: "x" }) }),
    ).toEqual({ executionId: MASK_FAILED, output: { owner: MASK_FAILED } });
    expect(await mask.value({ output: { Alice: 1, Bob: 2 } })).toEqual({
      output: { [MASK_FAILED]: 1, [`${MASK_FAILED}#2`]: 2 },
    });
    // a failure is not remembered as a key that holds nothing
    expect(JSON.stringify(await mask.value({ output: { Alice: 1 } }))).not.toContain("Alice");
  });

  it("ObservedWalk handles non-object content blocks, null-proto objects, default called, clean-key eviction at 4096, string/non-string Map keys, error own names, and AIMessage without tool_calls", () => {
    const reading = observerReading();
    // non-object content block returned by shown -> { type }
    const nonObjBlock = new HumanMessage({
      content: [{ type: "text", text: "hi" }],
    });
    const outBlock = walkedNow(
      new ObservedWalk(() => null, reading.texts, new Set()).value(nonObjBlock),
      (t) => t,
    ) as HumanMessage;
    expect(outBlock.content).toEqual([{ type: "text" }]);
    const outStrBlock = walkedNow(
      new ObservedWalk(() => "abc", observerReading().texts, new Set()).value(nonObjBlock),
      (t) => t,
    ) as HumanMessage;
    expect(outStrBlock.content).toEqual([{ type: "text" }]);

    // null-prototype object and prototype without constructor
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      a: "x",
      "Stryker was here": "y",
    });
    const noCtor = Object.assign(
      Object.create(Object.create(null) as object) as Record<string, unknown>,
      { b: "y" },
    );
    expect(
      walkedNow(
        new ObservedWalk((v) => v, reading.texts, new Set()).value([nullProto, noCtor]),
        (t) => (t === "Stryker was here" ? "<masked>" : t),
      ),
    ).toEqual([{ a: "x", "<masked>": "y" }, { b: "y" }]);

    // default called passes args through; AIMessage without tool_calls works; HumanMessage ignores tool_calls
    const aiWithCalls = new AIMessage({
      content: "hi",
      tool_calls: [{ id: "1", name: "t", args: { a: "v" } }],
    });
    const aiNoCalls = new AIMessage({ content: "hi" });
    Reflect.deleteProperty(aiNoCalls, "tool_calls");
    const walkedAi = walkedNow(
      new ObservedWalk((v) => v, reading.texts, new Set()).value([aiWithCalls, aiNoCalls]),
      (t) => t,
    ) as [AIMessage, AIMessage];
    expect(walkedAi[0].tool_calls?.[0]?.args).toEqual({ a: "v" });
    expect(walkedAi[1].tool_calls).toEqual([]);
    const humanWithExtra = Object.assign(new HumanMessage({ content: "hi" }), {
      tool_calls: [{ id: "x", name: "t", args: { k: "v" } }],
    });
    const calledTools: string[] = [];
    const walkedHuman = walkedNow(
      new ObservedWalk(
        (v) => v,
        reading.texts,
        new Set(),
        (tool, args) => {
          calledTools.push(tool);
          return args;
        },
      ).value(humanWithExtra),
      (t) => t,
    ) as HumanMessage;
    expect(walkedHuman).toBeInstanceOf(HumanMessage);
    expect(asFixture<{ tool_calls?: unknown }>(walkedHuman).tool_calls).toBeUndefined();
    expect(calledTools).toEqual([]);

    // clean-key cache boundary: stays intact at 4096, clears on 4097th key
    const askedKeys: string[] = [];
    const clean = new Set<string>();
    const maskKey = (t: string) => {
      askedKeys.push(t);
      return t;
    };
    const first4096 = Object.fromEntries(
      Array.from({ length: 4096 }, (_, i) => [`k${String(i)}`, 1]),
    );
    walkedNow(new ObservedWalk((v) => v, reading.texts, clean).value(first4096), maskKey);
    expect(clean.size).toBe(4096);
    askedKeys.length = 0;
    walkedNow(new ObservedWalk((v) => v, reading.texts, clean).value({ k0: 1 }), maskKey);
    expect(askedKeys).toEqual([]);
    walkedNow(new ObservedWalk((v) => v, reading.texts, clean).value({ kNew: 1 }), maskKey);
    expect(clean.size).toBe(1);
    expect(clean.has("k0")).toBe(false);

    // Map string framework key skips mask; non-string key stays non-string
    askedKeys.length = 0;
    const m = new Map<unknown, unknown>([
      ["executionId", 1],
      [3, 2],
    ]);
    const walkedMap = walkedNow(
      new ObservedWalk((v) => v, reading.texts, new Set()).value(m),
      maskKey,
    ) as Map<unknown, unknown>;
    expect(askedKeys).toEqual([]);
    expect(walkedMap.has(3)).toBe(true);
    expect(walkedMap.get(3)).toBe(2);

    // duplicate non-string members are not run through FreeKeys.free (would turn 99 into "99#2")
    const dupNonString = walkedNow(
      new ObservedWalk((v) => (typeof v === "number" ? 99 : v), reading.texts, new Set()).value(
        new Set([1, 2]),
      ),
      (t) => t,
    ) as Set<unknown>;
    expect([...dupNonString]).toEqual([99]);

    // error fields carry no stray "undefined" property
    const walkedErr = walkedNow(
      new ObservedWalk((v) => v, reading.texts, new Set()).value(new Error("boom")),
      (t) => t,
    ) as Error;
    expect(Object.getOwnPropertyNames(walkedErr)).not.toContain("undefined");
  });

  it("opaque-value covers writtenOf entries, gettersOf boundaries, errorFieldsOf message/stack, statusFieldsOf names and shadowing, and withFields descriptors", () => {
    expect(writtenOf(/a+/, false)).toStrictEqual({ as: { value: "/a+/" }, entries: [] });
    expect(writtenOf({ toJSON: () => "x" }, true)).toStrictEqual({
      as: { value: "x" },
      entries: [],
    });

    // empty statusFieldsOf on plain class; no stray property on errorFieldsOf
    class Plain {
      readonly value = 1;
    }
    expect(statusFieldsOf(new Plain())).toStrictEqual([]);
    expect(statusFieldsOf(Object.create(null) as object)).toStrictEqual([]);
    expect(errorFieldsOf(new Error("x")).map(({ name }) => name)).toEqual(
      expect.arrayContaining(["message", "stack"]),
    );
    expect(errorFieldsOf(new Error("x")).map(({ name }) => name)).not.toContain("Stryker was here");
    // message and stack are included even when not own properties
    const bareErr = new Error("x");
    Reflect.deleteProperty(bareErr, "message");
    Reflect.deleteProperty(bareErr, "stack");
    const bareNames = errorFieldsOf(bareErr).map(({ name }) => name);
    expect(bareNames).toEqual(expect.arrayContaining(["message", "stack"]));
    expect(bareNames).not.toContain("");

    // subclass method is not treated as a getter; Error.prototype / Object.prototype getters ignored
    class SubError extends Error {
      helper(): string {
        return "method";
      }
    }
    const subFields = errorFieldsOf(new SubError("hi")).map(({ name }) => name);
    expect(subFields).not.toContain("helper");
    expect(subFields).not.toContain("__proto__");

    // gettersOf stops at Error.prototype and at Object.prototype
    const errorProtoGetter = "testErrorProtoGetter";
    Object.defineProperty(Error.prototype, errorProtoGetter, {
      get: () => "secret",
      configurable: true,
    });
    try {
      expect(errorFieldsOf(new SubError("hi")).map(({ name }) => name)).not.toContain(
        errorProtoGetter,
      );
    } finally {
      Reflect.deleteProperty(Error.prototype, errorProtoGetter);
    }
    const plainProtoError = Object.create(Object.prototype) as Error;
    expect(errorFieldsOf(plainProtoError).map(({ name }) => name)).not.toContain("__proto__");

    // all STATUS_NAMES read from prototype getters; own property shadows getter
    const backing = {
      statusCode: 200,
      statusText: "OK",
      statusMessage: "OK",
      ok: true,
      code: "E",
      type: "basic",
      url: "https://a.co",
      method: "GET",
      redirected: false,
    };
    class Reply {
      status = 999; // own property shadows getter below
      get statusCode(): number {
        return backing.statusCode;
      }
      get statusText(): string {
        return backing.statusText;
      }
      get statusMessage(): string {
        return backing.statusMessage;
      }
      get ok(): boolean {
        return backing.ok;
      }
      get code(): string {
        return backing.code;
      }
      get type(): string {
        return backing.type;
      }
      get url(): string {
        return backing.url;
      }
      get method(): string {
        return backing.method;
      }
      get redirected(): boolean {
        return backing.redirected;
      }
    }
    Object.defineProperty(Reply.prototype, "status", {
      get() {
        return 201;
      },
      configurable: true,
    });
    const status = Object.fromEntries(
      statusFieldsOf(new Reply()).map(({ name, value }) => [name, value]),
    );
    expect(status).toStrictEqual({
      statusCode: 200,
      statusText: "OK",
      statusMessage: "OK",
      ok: true,
      code: "E",
      type: "basic",
      url: "https://a.co",
      method: "GET",
      redirected: false,
    });

    // withFields defines writable and configurable properties
    const target = withFields({}, [{ name: "a", value: 1, enumerable: true }]);
    expect(Object.getOwnPropertyDescriptor(target, "a")).toStrictEqual({
      value: 1,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });
});
