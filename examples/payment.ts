import { runExample } from "../skills/continuant/examples/payment.js";

export { createPaymentExample, runExample } from "../skills/continuant/examples/payment.js";

if (import.meta.main) console.log(await runExample());
