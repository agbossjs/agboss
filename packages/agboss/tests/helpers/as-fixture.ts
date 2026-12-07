/** A hand-built value standing in for a type the test does not construct in full: `asFixture<Type>(value)`. */
export const asFixture = <T>(value: T | object | null | undefined): T => value as T;
