import { createHash } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";
import { isObj, parseJson } from "./json.ts";
import type { Paise } from "./money.ts";

/*
 * The ledger is the guard's only stored state: one append-only file that is both
 * the audit log and the record of what was spent.
 *
 * Every line carries the hash of the line before it. An order is written down
 * before it is sent, so a crash in the middle leaves an order that is known to
 * be unclear, never one that is forgotten.
 */

export type OrderState =
  | "order_sending"
  | "order_waiting_for_payment"
  | "order_placed"
  | "order_not_placed"
  | "order_unclear";

export type Event = OrderState | "allowed" | "refused" | "held" | "approved" | "declined" | "payment_link_withheld";

/** One line. It never holds names, addresses, phone numbers or items. */
export interface Entry {
  event: Event;
  server?: string;
  tool?: string;
  reason?: string;
  /** The guard's own random id for one attempt to order. */
  order?: string;
  paise?: Paise;
  /** Hash of the items in the cart. */
  cart?: string;
  /** Hash of Swiggy's order id. */
  orderRef?: string;
  /** Hash of Swiggy's payment id. */
  payRef?: string;
}

export type Line = Entry & { seq: number; time: string; prev: string; hash: string };

export interface Order {
  id: string;
  server: string;
  cart: string;
  ref: string;
  payRef: string;
  /** The payment asks for an amount that the person has not accepted. */
  withheld: boolean;
  amount: Paise;
  sentAt: number;
  state: OrderState;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Hash of an order id or a payment id, for storage. */
export const orderRef = (id: string): string => sha256("order:" + id).slice(0, 16);
export const payRef = (id: string): string => sha256("payment:" + id).slice(0, 16);

const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** The calendar day in India, where a day's budget starts and ends. */
export const indiaDay = (ms: number): string => new Date(ms + INDIA_OFFSET_MS).toISOString().slice(0, 10);

/** Verifies the chain of hashes and returns the entries. Throws if any line was changed. */
export function checkLedger(raw: string): Line[] {
  const lines: Line[] = [];
  let prev = "";
  for (const row of raw.split("\n").slice(0, -1)) {
    const number = lines.length + 1;
    let line: unknown;
    try {
      line = parseJson(row);
    } catch {
      throw new Error(`ledger line ${number} cannot be read`);
    }
    const { hash, ...rest } = isObj(line) ? line : {};
    if (rest["seq"] !== number || rest["prev"] !== prev || hash !== sha256(JSON.stringify(rest))) {
      throw new Error(`ledger line ${number} was changed, removed or added by something else`);
    }
    prev = hash as string;
    lines.push(line as Line);
  }
  return lines;
}

export class Ledger {
  readonly #file: number;
  readonly #now: () => number;
  readonly #lines: Line[] = [];
  readonly #orders = new Map<string, Order>();
  #broken = false;
  #size = 0;

  /** Reads and checks the file, then continues it. */
  constructor(path: string, now: () => number = Date.now) {
    this.#now = now;
    this.#file = openSync(path, "a+", 0o600);
    try {
      const raw = readFileSync(path, "utf8");
      // A last line without its newline was never finished, so nothing was done
      // on the strength of it. It is safe to drop.
      const whole = raw.slice(0, raw.lastIndexOf("\n") + 1);
      for (const line of checkLedger(whole)) this.#apply(line);
      this.#size = Buffer.byteLength(whole);
      if (whole.length < raw.length) truncateSync(path, this.#size);
      for (const order of this.orders("order_sending")) {
        this.append({ event: "order_unclear", server: order.server, order: order.id, reason: "guard_stopped" });
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    closeSync(this.#file);
  }

  /**
   * Writes one entry to disk before returning. After a failed write every later
   * write fails too, and without an entry the guard sends nothing. The same goes
   * for a file that something else has written to, such as a second guard.
   */
  append(entry: Entry): void {
    if (this.#broken) throw new Error("the ledger cannot be written");
    if (fstatSync(this.#file).size !== this.#size) {
      this.#broken = true;
      throw new Error("something else wrote to the ledger, so this guard stopped working. Is a second guard running?");
    }
    const last = this.#lines.at(-1);
    const rest = {
      seq: (last?.seq ?? 0) + 1,
      time: new Date(this.#now()).toISOString(),
      ...entry,
      prev: last?.hash ?? "",
    };
    // Written and hashed from the same text, so optional fields cannot differ.
    const line = JSON.parse(JSON.stringify(rest)) as Line;
    line.hash = sha256(JSON.stringify(rest));
    try {
      this.#size += writeSync(this.#file, JSON.stringify(line) + "\n");
      fsyncSync(this.#file);
    } catch (error) {
      this.#broken = true;
      throw error;
    }
    this.#apply(line);
  }

  /** Moves an order to a new state, but only from one of the given states. */
  move(id: string, entry: Entry & { event: OrderState }, ...from: OrderState[]): boolean {
    const order = this.#orders.get(id);
    if (!order || !from.includes(order.state)) return false;
    this.append({ ...entry, server: order.server, order: id });
    return true;
  }

  #apply(line: Line): void {
    this.#lines.push(line);
    if (line.event === "order_sending" && line.order) {
      this.#orders.set(line.order, {
        id: line.order,
        server: line.server ?? "",
        cart: line.cart ?? "",
        ref: "",
        payRef: "",
        withheld: false,
        amount: line.paise ?? 0,
        sentAt: Date.parse(line.time),
        state: line.event,
      });
      return;
    }
    const order = this.#orders.get(line.order ?? "");
    if (!order) return;
    if (line.event === "payment_link_withheld") order.withheld = true;
    if (line.event === "approved" || line.event === "order_placed") order.withheld = false;
    if (!line.event.startsWith("order_")) return;
    order.state = line.event as OrderState;
    order.amount = line.paise ?? order.amount;
    order.ref = line.orderRef ?? order.ref;
    order.payRef = line.payRef ?? order.payRef;
  }

  /** Total of today's orders. Everything counts unless it is known not to have been placed. */
  spentToday(): Paise {
    const today = indiaDay(this.#now());
    let sum = 0;
    for (const order of this.#orders.values()) {
      if (order.state !== "order_not_placed" && indiaDay(order.sentAt) === today) sum += order.amount;
    }
    return sum;
  }

  /** Copies of all orders in one of the given states, oldest first. */
  orders(...states: OrderState[]): Order[] {
    return [...this.#orders.values()].filter((order) => states.includes(order.state)).map((order) => ({ ...order }));
  }

  /** The newest entries of the given kinds, newest first. */
  recent(count: number, events: Event[]): Line[] {
    return this.#lines.filter((line) => events.includes(line.event)).slice(-count).reverse();
  }
}
