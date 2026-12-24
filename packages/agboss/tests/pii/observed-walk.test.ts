/** Review 0.1.4: what an observer, a trace and a record show of a value holds no personal data, wherever the value keeps it. */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf, type ObservabilityMask } from "../../src/pii/observability-mask.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { validate } from "../../src/dto/schema.js";
import { policySetOf } from "./policy-set.helpers.js";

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
});
