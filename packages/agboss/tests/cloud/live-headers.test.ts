/** #1619: the headers a server declares, read at each request, and the secrets they were made of. */
import { describe, expect, it } from "vitest";
import { declaredHeadersOf, secretsIn, withSecretsOf } from "../../src/cloud/live-headers.js";
import { resolvedSecret } from "../../src/environments/secret.js";
import { rotating, TestStore } from "../environments/support/rotating.js";

const token = resolvedSecret("TOKEN", "t-1");
const team = resolvedSecret("TEAM", "team-1");

describe("#1619: declared headers", () => {
  it("are texts, secrets revealed and bearers made of either; an unset optional one is left out", () => {
    const headers = declaredHeadersOf({
      Authorization: { kind: "bearer", secret: token },
      "x-text-bearer": { kind: "bearer", secret: "plain" },
      "x-team": team,
      "x-plain": "p",
      "x-unset": undefined,
      "x-unset-bearer": { kind: "bearer", secret: undefined },
      "x-null": null,
      "x-other": { kind: "other", secret: "no" },
    });

    expect(headers).toEqual({
      Authorization: "Bearer t-1",
      "x-text-bearer": "Bearer plain",
      "x-team": "team-1",
      "x-plain": "p",
    });
  });

  it("remember the secrets they were made of: the one of Authorization is the credential, another is beside it", () => {
    const headers = declaredHeadersOf({ AUTHORIZATION: token, "x-team": team, "x-plain": "p" });

    expect(secretsIn(headers)).toEqual([
      { secret: token, value: "t-1", isHeader: false },
      { secret: team, value: "team-1", isHeader: true },
    ]);
    expect(secretsIn({ ...headers })).toEqual([]);
    const merged = withSecretsOf({ ...headers, more: "m" }, headers);
    expect(merged).toMatchObject({ more: "m" });
    expect(secretsIn(merged)).toEqual(secretsIn(headers));
  });

  it("hold what the secret holds when they are read; ones read before keep what they were given", async () => {
    const store = new TestStore("k1");
    const { secrets, clock, manager } = await rotating([["ref", store]]);
    const declared = { "x-key": secrets[0] };
    const before = declaredHeadersOf(declared);

    store.value = "k2";
    await clock.advance(60_000 as never);

    expect(declaredHeadersOf(declared)).toEqual({ "x-key": "k2" });
    expect(before).toEqual({ "x-key": "k1" });
    expect(secretsIn(before)[0]?.value).toBe("k1");
    await manager.close();
  });
});
