// A helper module of the raw-console fixture (#1610): the global `console` a component reaches through it.
const out = console;

export const shout = (text: string): void => {
  out.warn(text);
};
