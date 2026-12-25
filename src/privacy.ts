import { isObj, list, parseJson, text, type Obj } from "./json.ts";

const HIDDEN = "[phone hidden]";
const PHONE_KEY = /phone|mobile|contact_?(number|no)/i;
const ID_KEY = /(^id|_id|Id|_ref|Ref)$/;
// Indian mobile numbers, with or without the country code, also written in two groups.
const PHONE = /(?<![\d.])(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?![\d])/g;

/** Replaces phone numbers in a text. Known ids that look like one stay. */
export const hidePhones = (words: string, ids: ReadonlySet<string> = new Set()): string => words.replace(PHONE, (found) => (ids.has(found) ? found : HIDDEN));

/**
 * What an agent gets from a tool result: text and data, without phone numbers.
 * Cards, pictures and attached files are left out, because the guard cannot check them.
 */
export function forAgent(result: Obj): Obj {
  const ids = new Set<string>();
  const collect = (value: unknown, key = ""): void => {
    if (Array.isArray(value)) value.forEach((inner) => collect(inner, key));
    else if (isObj(value)) Object.entries(value).forEach(([name, inner]) => collect(inner, name));
    else if (ID_KEY.test(key)) ids.add(text(value));
  };
  const strip = (value: unknown, key = ""): unknown => {
    if (Array.isArray(value)) return value.map((inner) => strip(inner, key));
    if (isObj(value)) {
      return Object.fromEntries(Object.entries(value).filter(([name]) => !PHONE_KEY.test(name)).map(([name, inner]) => [name, strip(inner, name)]));
    }
    if (ID_KEY.test(key)) return value;
    const hidden = hidePhones(text(value), ids);
    return hidden === text(value) ? value : hidden;
  };
  const json = (words: string): unknown => {
    if (!/^\s*[[{]/.test(words)) return undefined;
    try {
      return parseJson(words);
    } catch {
      return undefined;
    }
  };

  const data = result["structuredContent"];
  const texts = list(result["content"]).filter((block) => block["type"] === "text").map((block) => text(block["text"]));
  collect(data);
  texts.forEach((words) => collect(json(words)));
  return {
    ...(result["isError"] === true ? { isError: true } : {}),
    content: texts.map((words) => {
      const parsed = json(words);
      return { type: "text", text: parsed === undefined ? hidePhones(words, ids) : JSON.stringify(strip(parsed)) };
    }),
    ...(isObj(data) ? { structuredContent: strip(data) } : {}),
  };
}
