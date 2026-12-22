/**
 * A value made on its first call and kept: a feature set a test file shares is made inside the first test that asks
 * for it, so a mutant of the code that makes it fails that test (a hook or the top of a file is outside any test).
 */
export function memo<T>(make: () => T): () => T {
  let made: { readonly value: T } | undefined;
  return () => {
    made ??= { value: make() };
    return made.value;
  };
}
