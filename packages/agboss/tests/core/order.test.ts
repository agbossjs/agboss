import { describe, expect, it } from "vitest";
import { byName, isHeldOtherwiseSorted } from "../../src/core/order.js";
import { outputOf } from "../helpers/process.js";

/**
 * The order hashes and the names a checkpoint stores rest on. When this fails on a new version of Node, that version sorts
 * by other collation data and is not supported: the list is never updated, that would hold paused executions.
 */
const GOLDEN = [
  "aa-action",
  "AaDto",
  "AADto",
  "AddressNoteDto",
  "ApiNoteDto",
  "APINoteDto",
  "list:XDto",
  "notify-recruiter-action",
  "OfferMailer",
  "step_2",
  "step-10-action",
  "step-2-action",
  "step$2",
  "XDto",
  "Zoo2Dto",
  "ZooDto",
];

/** Every name of one or two of these characters. */
const CHARACTERS = ["a", "A", "b", "Z", "z", "1", "2", "-", "_", "$"];
const NAMES = CHARACTERS.flatMap((first) => [
  first,
  ...CHARACTERS.map((second) => `${first}${second}`),
]);

describe("byName", () => {
  it("AC5: sorts the fixed list of names as every supported version does", () => {
    expect([...GOLDEN].reverse().sort(byName)).toEqual(GOLDEN);
  });

  it("calls no two different names equal, and a name equal to itself", () => {
    const equal = NAMES.flatMap((left) =>
      NAMES.filter((right) => left !== right && byName(left, right) === 0),
    );

    expect(equal).toEqual([]);
    expect(NAMES.map((name) => byName(name, name)).every((order) => order === 0)).toBe(true);
  });

  it("orders names English calls equal by their code units, in both directions", () => {
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";

    expect(composed.localeCompare(decomposed, "en")).toBe(0);
    expect(byName(decomposed, composed)).toBe(-1);
    expect(byName(composed, decomposed)).toBe(1);
  });

  it("gives one order whatever the locale of the process, where the default order is another", async () => {
    const module = new URL("../../src/core/order.ts", import.meta.url).href;
    const names = [...NAMES, ...GOLDEN, "ch-action", "h-action", "iAction", "IAction"];
    const script = `import { byName } from ${JSON.stringify(module)};
      const names = ${JSON.stringify(names)};
      process.stdout.write(JSON.stringify({
        byName: [...names].sort(byName),
        byDefault: [...names].sort((a, b) => a.localeCompare(b)),
      }));`;
    const orders = await Promise.all(
      ["da_DK.UTF-8", "cs_CZ.UTF-8", "tr_TR.UTF-8"].map(
        async (locale) =>
          JSON.parse(
            await outputOf(process.execPath, ["--input-type=module", "-e", script], {
              env: { ...process.env, LANG: locale, LC_ALL: locale },
            }),
          ) as { readonly byName: string[]; readonly byDefault: string[] },
      ),
    );
    const expected = [...names].sort(byName);

    expect(orders.map((one) => one.byName)).toEqual([expected, expected, expected]);
    for (const { byDefault } of orders) expect(byDefault).not.toEqual(expected);
  });
});

describe("isHeldOtherwiseSorted", () => {
  const SLOT = "list:oneOf(AaDto,ZDto)";

  it.each([
    ["the same classes in another order", ["TopicDto", "list:oneOf(ZDto,AaDto)"], true],
    ["the slot itself", [SLOT], false],
    ["a list of one of its classes", ["list:AaDto", "AaDto"], false],
    ["a list of other classes", ["list:oneOf(AaDto,YDto)", "list:oneOf(AaDto,ZDto,YDto)"], false],
    ["nothing", [], false],
  ])("%s", (_name, held, expected) => {
    expect(isHeldOtherwiseSorted(held, SLOT)).toBe(expected);
  });
});
