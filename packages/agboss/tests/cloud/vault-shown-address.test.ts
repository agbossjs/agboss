/** `agboss describe` shows where Vault is by its origin alone: a login, a path or a query of the address may hold a secret. */
import { describe, expect, it } from "vitest";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import { env, secret } from "../../src/index.js";
import type { TextSetting } from "../../src/models/model-driver.js";

function driverAt(address: TextSetting) {
  return VaultSecretProvider({ address, auth: { kind: "token", token: secret("VAULT_TOKEN") } });
}

describe("#2006: the Vault address as describe shows it", () => {
  it.each([
    [
      "https://user:PLANTED@vault.internal:8200/a/b?q=PLANTED#PLANTED",
      "https://vault.internal:8200",
    ],
    ["http://vault.internal:8200/v1", "http://vault.internal:8200"],
    ["xhttps://vault.internal", "(invalid address)"],
    ["ftp://vault.internal", "(invalid address)"],
    ["not an address", "(invalid address)"],
  ])("%s is shown as %s", (address, shown) => {
    expect(driverAt(address).describes).toBe(`vault ${shown} (token)`);
  });

  it("an address of the environment is shown by its variable", () => {
    expect(driverAt(env("VAULT_ADDR")).describes).toBe("vault $VAULT_ADDR (token)");
  });

  it("one secret is shown with where it is read from", () => {
    expect(driverAt("https://vault.internal:8200/a").describesSecret?.("agboss/llm")).toBe(
      "vault https://vault.internal:8200 (secret/agboss/llm) via token",
    );
  });
});
