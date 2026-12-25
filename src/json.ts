export type Obj = { [key: string]: unknown };

type RawJson = { rawJSON: (text: string) => unknown; isRawJSON: (value: unknown) => boolean };
const { rawJSON, isRawJSON } = JSON as unknown as RawJson;

/** Parses JSON and keeps whole numbers that JavaScript would round, such as long order ids. */
export function parseJson(text: string): unknown {
  const keepBigNumbers = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "")
      ? rawJSON(context!.source!)
      : value;
  return JSON.parse(text, keepBigNumbers as (key: string, value: unknown) => unknown);
}

export const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isRawJSON(value);

export const obj = (value: unknown): Obj => (isObj(value) ? value : {});

export const list = (value: unknown): Obj[] => (Array.isArray(value) ? value.filter(isObj) : []);

/** Text form of an id or a label. Numbers count, because Swiggy sends some ids as numbers. */
export function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || isRawJSON(value)) return JSON.stringify(value);
  return "";
}

/** JSON at the start of a line, as in "Found 2:\n[…]", and the words before it. */
function jsonIn(words: string): { before: string; data: unknown } | undefined {
  const start = words.search(/^[ \t]*[[{]/m);
  if (start < 0) return undefined;
  try {
    return { before: words.slice(0, start), data: parseJson(words.slice(start)) };
  } catch {
    return undefined;
  }
}

/**
 * Rebuilds a value and passes every text and number in it through `change`, also
 * inside JSON that is sent as text. What does not change stays exactly as it was.
 * Fields whose name matches `drop` are left out.
 */
export function mapWords(value: unknown, change: (words: string, key: string) => string, drop?: RegExp, key = ""): unknown {
  if (Array.isArray(value)) return value.map((inner) => mapWords(inner, change, drop, key));
  if (isObj(value)) {
    return Object.fromEntries(Object.entries(value).filter(([name]) => !drop?.test(name)).map(([name, inner]) => [name, mapWords(inner, change, drop, name)]));
  }
  const words = text(value);
  const json = typeof value === "string" ? jsonIn(words) : undefined;
  if (json) {
    const after = JSON.stringify(mapWords(json.data, change, drop, key));
    const before = change(json.before, key);
    return before === json.before && after === JSON.stringify(json.data) ? value : before + after;
  }
  const changed = change(words, key);
  return changed === words ? value : changed;
}
