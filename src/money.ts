/** An amount in whole paise. Limits are never compared as floating-point rupees. */
export type Paise = number;

export const rupees = (n: number): Paise => Math.round(n * 100);

/**
 * Reads the forms Swiggy uses: a JSON number, or text such as "₹1,234.50".
 * Part of a paisa rounds up. Anything else is not an amount.
 */
export function parseMoney(value: unknown): Paise | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const text = String(value).replace(/₹|Rs\.|[,\s]/g, "");
  const match = /^(\d{1,9})(?:\.(\d{1,20}))?$/.exec(text);
  if (!match) return undefined;
  const fraction = (match[2] ?? "").padEnd(2, "0");
  const paise = Number(match[1]) * 100 + Number(fraction.slice(0, 2));
  return /[1-9]/.test(fraction.slice(2)) ? paise + 1 : paise;
}

const format = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Formats an amount the way it is written in India: ₹1,23,456.50. */
export const showMoney = (paise: Paise): string => "₹" + format.format(paise / 100).replace(/\.00$/, "");
