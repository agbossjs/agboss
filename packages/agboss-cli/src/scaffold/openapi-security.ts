/** What an operation's `security` says against the document's (#1625): the schemes its calls use when they differ. */

/** The schemes of the first requirement that names any; none when every requirement is empty or there are none. */
export const schemesOf = (
  requirements: readonly Record<string, unknown>[] | undefined,
): readonly string[] =>
  Object.keys(
    requirements?.find((requirement) => Object.keys(requirement).length > 0) ?? {},
  ).sort();

/** What an operation's own `security` says against the document's: undefined when it says nothing new. */
export function operationSecurity(
  own: readonly Record<string, unknown>[] | undefined,
  shared: readonly Record<string, unknown>[] | undefined,
): readonly string[] | undefined {
  if (own === undefined) return undefined;
  const schemes = schemesOf(own);
  return schemes.join(",") === schemesOf(shared).join(",") ? undefined : schemes;
}
