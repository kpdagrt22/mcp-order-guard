import { isObj, list, mapWords, text, type Obj } from "./json.ts";
import { aroundLinks, isLinkField } from "./links.ts";

const HIDDEN = "[phone hidden]";
const PHONE_KEY = /phone(?!pe)|mobile|contact_?(number|no)/i;
const ID_KEY = /(?:^|_)(?:ids?|ref|sku)$|(?:I[dD]s?|Ref|Sku|SKU)$/;
/** The id of a person is often their phone number, so it gets no exception. */
const PERSON_KEY = /user|customer|account|profile|login/i;
// Indian mobile numbers, with or without a prefix, in one piece or in groups. A number
// glued to other letters, such as paas_9876543210, is part of an id.
const PHONE = /(?:(?<![\w.])|(?<=\b(?:phone|mobile|mob|tel|ph)))(?:(?:\+|00)?91[\s.-]?|0)?(?:[6-9]\d{4}[\s.-]?\d{5}|[6-9]\d{2}([\s.-])\d{3}\1\d{4}|[6-9]\d{3}([\s.-])\d{3}\2\d{3})(?!\w)/gi;

const lastTen = (words: string) => words.replace(/\D/g, "").slice(-10);

/** Replaces phone numbers in a text. Ids that look like one stay, and so do payment links, which would break. */
export function hidePhones(words: string, ids: readonly string[] = [], phones: readonly string[] = []): string {
  const hide = (part: string) => phones.reduce((all, phone) => all.replaceAll(phone, HIDDEN), part).replace(PHONE, (found) => (ids.some((id) => id.includes(found)) ? found : HIDDEN));
  return aroundLinks(words, (link) => link, hide);
}

/**
 * What an agent gets from a tool result: text and data, without phone numbers.
 * Cards, pictures and attached files are left out, because the guard cannot check them.
 */
export function forAgent(result: Obj): Obj {
  const data = result["structuredContent"];
  const plain: Obj = {
    ...(result["isError"] === true ? { isError: true } : {}),
    content: list(result["content"]).filter((block) => block["type"] === "text").map((block) => ({ type: "text", text: text(block["text"]) })),
    ...(isObj(data) ? { structuredContent: data } : {}),
  };

  const phones = new Set<string>();
  const ids = new Set<string>();
  mapWords(plain, (words, key) => {
    if (PHONE_KEY.test(key)) phones.add(lastTen(words));
    else if (ID_KEY.test(key) && !PERSON_KEY.test(key)) ids.add(words);
    return words;
  });
  const knownPhones = [...phones].filter((phone) => phone.length === 10);
  const knownIds = [...ids].filter((id) => !knownPhones.some((phone) => id.includes(phone)));
  return mapWords(plain, (words, key) => (isLinkField(key) ? words : hidePhones(words, knownIds, knownPhones)), PHONE_KEY) as Obj;
}
