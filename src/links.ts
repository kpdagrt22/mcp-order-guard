import { mapWords } from "./json.ts";
import { parseMoney, type Paise } from "./money.ts";

/** Any address with a scheme, up to the next space, quote or angle bracket. */
const ADDRESS = /[a-z0-9+.-]{0,30}:\/\/[^\s"'<>]*/gi;
const PAYEE_OR_AMOUNT = /(?:[?&;]|\\u0026)(?:am|amount|pa)=/i;
/** Fields that hold a payment link, whatever it looks like. */
const LINK_KEY = /^(?:upi_?intent|bridge)_?(?:url|link)$/i;

export const isLinkField = (key: string): boolean => LINK_KEY.test(key);

/** Punctuation after a link belongs to the sentence or to Markdown, not to the link. */
export const trimLink = (link: string): string => link.replace(/[).,;:!?*_~\]}]+$/, "");

/** Splits a text at its payment links and passes each part to one of two functions. */
export function aroundLinks(words: string, link: (link: string) => string, rest: (words: string) => string): string {
  let out = "";
  let at = 0;
  for (const found of words.matchAll(ADDRESS)) {
    if (!PAYEE_OR_AMOUNT.test(found[0])) continue;
    out += rest(words.slice(at, found.index)) + link(found[0]);
    at = found.index + found[0].length;
  }
  return out + rest(words.slice(at));
}

export const withoutLinks = (words: string): string => words.replace(ADDRESS, "[link left out]");

/** Every payment link in a result, wherever it is. Bridge links are opaque: they do not show an amount. */
export function paymentLinks(value: unknown): { upi: string[]; bridge: string[] } {
  const upi: string[] = [];
  const bridge: string[] = [];
  const add = (link: string) => (upi.push(link), link);
  mapWords(value, (words, key) => {
    if (!isLinkField(key)) return aroundLinks(words, add, (rest) => rest);
    (/^bridge/i.test(key) ? bridge : upi).push(words);
    return words;
  });
  return { upi, bridge };
}

/** The amount a UPI link asks for. If it names several, the highest counts. */
export function upiAmount(link: string): Paise | undefined {
  const plain = trimLink(link).replace(/&amp;|\\u0026/g, "&");
  const query = new URLSearchParams(plain.slice(plain.indexOf("?") + 1).split("#")[0]);
  const amounts = [...query].filter(([name]) => /^(?:am|amount)$/i.test(name)).map(([, value]) => parseMoney(value));
  if (amounts.length === 0 || amounts.includes(undefined)) return undefined;
  return Math.max(...(amounts as Paise[]));
}

/** Only a web link on Swiggy's own domain is shown to the person. */
export function safeLink(link: string, base: URL): string {
  if (!URL.canParse(link)) return "";
  const url = new URL(link);
  const swiggy = url.protocol === "https:" && (url.hostname === "swiggy.com" || url.hostname.endsWith(".swiggy.com"));
  return swiggy || url.origin === base.origin ? url.href : "";
}
