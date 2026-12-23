/**
 * What may be said of an error a driver or the network threw (#1624): a driver's message can carry the connection URL
 * with its user and password, so the message is never printed — only the error's `code` (`ECONNREFUSED`,
 * `ENOTFOUND`, a framework code) or, failing that, its class name.
 */
export function reasonOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return "an error";
  const code: unknown = Reflect.get(error, "code");
  if (typeof code === "string" && /^[\w.-]{1,64}$/u.test(code)) return code;
  const name: unknown = Reflect.get(error, "name");
  return typeof name === "string" && /^\w{1,64}$/u.test(name) ? name : "an error";
}
