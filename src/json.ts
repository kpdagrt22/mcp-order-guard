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
