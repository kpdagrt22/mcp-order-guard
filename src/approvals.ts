import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Paise } from "./money.ts";
import { proposalHash, type Proposal } from "./shops.ts";

export type ApprovalState = "waiting" | "approved" | "declined" | "used" | "replaced";

/** One question to the person. An answer counts once, for exactly this proposal, for a short time. */
export interface Approval {
  id: string;
  hash: string;
  proposal: Proposal;
  notes: string[];
  expires: number;
  state: ApprovalState;
  /** Resolves when the person answers or the question is replaced. */
  answered: Promise<void>;
  /** Set when Swiggy asks for a different amount than the one approved. */
  payment?: { order: string; approved: Paise; asked: Paise | undefined; link: string };
}

const KEEP = 50;

export class Approvals {
  readonly #now: () => number;
  readonly #lifetimeMs: number;
  readonly #resolvers = new WeakMap<Approval, () => void>();
  #all: Approval[] = [];

  constructor(lifetimeMs: number, now: () => number) {
    this.#lifetimeMs = lifetimeMs;
    this.#now = now;
  }

  /** The newest valid answer or open question for exactly this proposal. */
  find(proposal: Proposal): Approval | undefined {
    const hash = proposalHash(proposal);
    return this.#all.findLast(
      (a) => !a.payment && a.hash === hash && a.expires > this.#now() && ["waiting", "approved", "declined"].includes(a.state),
    );
  }

  /**
   * Asks about a proposal. Older questions and unused approvals for the same shop
   * end here, so the newest question a person sees is the only one that counts.
   */
  ask(proposal: Proposal, notes: string[], payment?: Approval["payment"]): Approval {
    if (!payment) this.withdraw(proposal.cart.shop);
    const { promise, resolve } = Promise.withResolvers<void>();
    const approval: Approval = {
      id: randomBytes(16).toString("hex"),
      hash: proposalHash(proposal),
      proposal,
      notes,
      expires: this.#now() + this.#lifetimeMs,
      state: "waiting",
      answered: promise,
      ...(payment ? { payment } : {}),
    };
    this.#resolvers.set(approval, resolve);
    // Old questions are forgotten, but an open one about a payment stays until its time is up.
    const newest = [...this.#all, approval];
    this.#all = newest.filter((a, i) => i >= newest.length - KEEP || (a.payment && a.state === "waiting" && a.expires > this.#now()));
    return approval;
  }

  /** Ends all open questions and unused approvals for a shop's cart. */
  withdraw(shop: string): void {
    for (const old of this.#all) {
      const open = old.state === "waiting" || old.state === "approved";
      if (open && !old.payment && old.proposal.cart.shop === shop) this.#settle(old, "replaced");
    }
  }

  waiting(): Approval[] {
    return this.#all.filter((a) => a.state === "waiting" && a.expires > this.#now());
  }

  /** Records the person's answer. Returns nothing if the question is gone, answered or too old. */
  answer(id: string, yes: boolean): Approval | undefined {
    const approval = this.waiting().find((a) => a.id === id);
    if (approval) this.#settle(approval, yes ? "approved" : "declined");
    return approval;
  }

  /** Uses up an approval, so that it can never allow a second order. */
  use(approval: Approval): void {
    approval.state = "used";
  }

  #settle(approval: Approval, state: ApprovalState): void {
    approval.state = state;
    this.#resolvers.get(approval)?.();
  }
}

// Without characters that look alike. Eight of them cannot be guessed over HTTP,
// so wrong tries need no pause, which an agent could use to lock the person out.
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * The code that a person types to approve, like a UPI PIN. The guard shows it in
 * its own terminal only. The agent is never told it.
 */
export class GuardCode {
  readonly #say: (line: string) => void;
  readonly #code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  #wrong = 0;

  constructor(say: (line: string) => void) {
    this.#say = say;
    say(`Guard code: ${this.#code.slice(0, 4)}-${this.#code.slice(4)}   (keep it from the agent)`);
  }

  check(input: string): boolean {
    const given = Buffer.from(input.toUpperCase().replace(/[^A-Z0-9]/g, ""));
    const right = Buffer.from(this.#code);
    if (given.length === right.length && timingSafeEqual(given, right)) return true;
    this.#wrong++;
    if (this.#wrong <= 3 || this.#wrong % 1000 === 0) this.#say(`Wrong guard code, ${this.#wrong} so far. If this was not you, the agent may be trying.`);
    return false;
  }
}
