import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GuardCode } from "./approvals.ts";
import { DEFAULTS, Guard } from "./guard.ts";
import { checkLedger, Ledger } from "./ledger.ts";
import { parseMoney, showMoney } from "./money.ts";
import { createServer } from "./server.ts";
import { SHOPS } from "./shops.ts";
import { Swiggy } from "./swiggy.ts";

const HELP = `Order guard for Swiggy's MCP server

  node src/main.ts                  start the guard
  node src/main.ts verify FILE      check that a ledger was not changed

Options for starting:
  --per-order 500        most that one order may cost, in rupees
  --per-day 1000         most that all orders of one day may cost, in rupees
  --pay Cash,UPI         allowed ways to pay: Cash, UPI, SwiggyPay
  --wait 45              seconds an order call waits for your approval
  --port 8765            port on this computer
  --ledger ledger.jsonl  file for the log and the budget
  --swiggy URL           Swiggy's MCP address, or the practice server
`;

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

function options() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "per-order": { type: "string", default: "500" },
      "per-day": { type: "string", default: "1000" },
      pay: { type: "string", default: DEFAULTS.payments.join(",") },
      wait: { type: "string", default: String(DEFAULTS.waitMs / 1000) },
      port: { type: "string", default: "8765" },
      ledger: { type: "string", default: "ledger.jsonl" },
      swiggy: { type: "string", default: "https://mcp.swiggy.com" },
      help: { type: "boolean", default: false },
    },
  });
  return { values, positionals };
}

function whole(name: string, value: string, max: number): number {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= max ? number : fail(`--${name} must be a whole number up to ${max}.`);
}

function start(values: ReturnType<typeof options>["values"]): void {
  const perOrder = parseMoney(values["per-order"]) ?? fail("--per-order must be an amount in rupees.");
  const perDay = parseMoney(values["per-day"]) ?? fail("--per-day must be an amount in rupees.");
  const payments = values.pay.split(",").map((name) => name.trim());
  if (!payments.every((name) => ["Cash", "UPI", "SwiggyPay"].includes(name))) fail("--pay takes Cash, UPI and SwiggyPay, separated by commas.");
  const port = whole("port", values.port, 65535);
  const base = URL.canParse(values.swiggy) ? new URL(values.swiggy) : fail("--swiggy must be a web address.");
  if (base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(base.hostname)) fail("--swiggy must use https, except on this computer.");

  const page = `http://localhost:${port}/`;
  const say = (line: string) => console.log(`${new Date().toLocaleTimeString("en-GB")}  ${line}`);
  let ledger: Ledger;
  try {
    ledger = new Ledger(values.ledger);
  } catch (error) {
    return fail(`The guard did not start: ${(error as Error).message} (${values.ledger}).`);
  }
  const guard = new Guard(new Swiggy(base), ledger, { ...DEFAULTS, perOrder, perDay, payments, waitMs: whole("wait", values.wait, 600) * 1000, page, say, now: Date.now });
  const code = new GuardCode(say);
  const server = createServer(guard, code);
  server.on("error", (error) => fail(`The guard did not start: ${error.message}`));
  server.listen(port, "127.0.0.1", () => {
    say(`Limits: ${showMoney(perOrder)} per order, ${showMoney(perDay)} per day, paid by ${payments.join(" or ")}`);
    say(`Swiggy: ${base.origin}`);
    say(`You: open ${page}`);
    for (const shop of SHOPS) say(`Agent: connect to ${page}${shop.path}  (${shop.name})`);
  });
}

const { values, positionals } = options();
if (values.help) console.log(HELP);
else if (positionals[0] === "verify") {
  try {
    const raw = readFileSync(positionals[1] ?? values.ledger, "utf8");
    const lines = checkLedger(raw);
    if (raw !== "" && !raw.endsWith("\n")) throw new Error("the last line is unfinished");
    console.log(`OK: ${lines.length} entries, none changed. Last hash: ${lines.at(-1)?.hash ?? "none"}`);
  } catch (error) {
    fail(`NOT OK: ${(error as Error).message}`);
  }
} else if (positionals.length > 0) fail(HELP);
else start(values);
