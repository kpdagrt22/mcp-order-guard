import { FakeSwiggy, type Fault } from "./swiggy.ts";

const fake = await new FakeSwiggy().listen(Number(process.env["PORT"] ?? 9100));
fake.fault = (process.argv[2] ?? "none") as Fault;
console.log(`Practice server at ${fake.url.origin}. It is not Swiggy, and no order here is real.`);
console.log(`Start the guard with: node src/main.ts --swiggy ${fake.url.origin}`);
if (fake.fault !== "none") console.log(`The next order will show the problem "${fake.fault}".`);
