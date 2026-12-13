import { expect, test } from "bun:test";
import { runExample } from "../examples/payment.js";

test("payment example recovers the actual charged amount without another debit", async () => {
	const result = await runExample();
	expect(result.uncertain).toBe("uncertain");
	expect(result.waiting).toBe("paymentUncertain");
	expect(result.recovered).toBe("settled");
	expect(result.status).toBe("paid");
	expect(result.chargeAttempts).toBe(1);
	expect(result.charges).toEqual([{ orderId: "42", amount: 5000 }]);
});

test("approval and query examples expose inferred results", async () => {
	const { row } = await import("../examples/approval.js");
	const { record } = await import("../examples/queries.js");
	expect(row.status).toBe("approved");
	expect(record).toEqual({ id: "42", title: "Example" });
});
