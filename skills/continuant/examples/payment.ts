import { Database } from "bun:sqlite";
import { defineMachine } from "continuant";
import {
	defineDurableEffect,
	type EffectOutcome,
	type EffectRecord,
	type EffectStorage,
} from "continuant/effects";

type Order = {
	id: string;
	status: "pending" | "paymentPending" | "paymentUncertain" | "paid" | "paymentFailed";
	amount: number;
};
type PaymentInput = { orderId: string; amount: number };
type CommandRecord = {
	key: string;
	fingerprint: string;
	attempt: number;
	row: Order & { status: "paymentPending" };
};
type PaymentRecord = EffectRecord<PaymentInput, string>;
type Provider = {
	charge: (input: PaymentInput, key: string) => Promise<EffectOutcome<string>>;
	find: (key: string) => Promise<EffectOutcome<string> | { status: "absent" }>;
};

// Existing application transaction boundary; calls in this demo are serial.
async function transaction<Value>(db: Database, work: (tx: Database) => Promise<Value>) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const value = await work(db);
		db.exec("COMMIT");
		return value;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

function readRecord<Value>(tx: Database, kind: string, id: string) {
	const row = tx
		.query<{ data: string }, [string, string]>(
			"SELECT data FROM records WHERE kind = ? AND id = ?",
		)
		.get(kind, id);
	return row ? (JSON.parse(row.data) as Value) : undefined;
}

export function createPaymentExample(db: Database, provider: Provider) {
	const storage: EffectStorage<Database, PaymentInput, string> = {
		load: ({ input: tx = db, id }) => readRecord<PaymentRecord>(tx, "effect", id),
		create: ({ input: tx, row }) => {
			const result = tx.run(
				"INSERT INTO records VALUES ('effect', ?, ?, ?) ON CONFLICT DO NOTHING",
				[row.id, row.version, JSON.stringify(row)],
			);
			return result.changes ? row : undefined;
		},
		save: ({ id, version, row, apply }) =>
			transaction(db, async (tx) => {
				const result = tx.run(
					"UPDATE records SET version = ?, data = ? WHERE kind = 'effect' AND id = ? AND version = ?",
					[row.version, JSON.stringify(row), id, version],
				);
				if (!result.changes) return undefined;
				await apply?.({ input: tx });
				return row;
			}),
	};
	const payment = defineDurableEffect({
		name: "payment",
		load: storage.load,
		create: storage.create,
		save: storage.save,
		leaseMs: 30_000,
		maximumIdempotencyAgeMs: 86_400_000,
		input: (value: PaymentInput) => {
			if (!value.orderId || !Number.isSafeInteger(value.amount) || value.amount <= 0) {
				throw new Error("Invalid payment");
			}
			return value;
		},
		handle: ({ input, idempotencyKey }) => provider.charge(input, idempotencyKey),
		reconcile: ({ idempotencyKey }) => provider.find(idempotencyKey),
	});
	const orders = defineMachine({
		name: "order",
		key: "id",
		state: "status",
		states: ["pending", "paymentPending", "paymentUncertain", "paid", "paymentFailed"],
		input: (connection: Database) => connection,
		lock: ({ input: tx, id }: { input: Database; id: string }) =>
			tx
				.query<Order, [string]>("SELECT id, status, amount FROM orders WHERE id = ?")
				.get(id) ?? undefined,
		authorize: ({ actor, event }) => {
			const required = event === "requestPayment" ? "customer" : "provider";
			if (actor.id !== required) throw new Error("Not authorized");
		},
		save: ({ input: tx, id, from, to, event, idempotency }) => {
			const row =
				tx
					.query<Order, [string, string, string]>(
						"UPDATE orders SET status = ? WHERE id = ? AND status = ? RETURNING id, status, amount",
					)
					.get(to, id, from) ?? undefined;
			if (!row) return;
			if (event === "requestPayment" && idempotency) {
				const entry = {
					key: idempotency.key,
					fingerprint: idempotency.fingerprint,
					attempt: idempotency.attempt,
					row,
				};
				tx.run("INSERT INTO records VALUES ('command', ?, 0, ?)", [
					entry.key,
					JSON.stringify(entry),
				]);
			}
			return row;
		},
		observe: ({ input: tx, id }) => ({
			amount: tx
				.query<{ amount: number }, [string]>("SELECT amount FROM orders WHERE id = ?")
				.get(id)?.amount,
		}),
		onTransitionSuccess: () => {},
		events: {
			requestPayment: {
				from: ["pending"],
				to: "paymentPending",
				idempotency: {
					input: () => undefined,
					identify: ({ input: tx, key, fingerprint }) => {
						const previous = readRecord<CommandRecord>(tx, "command", key);
						if (!previous) return { key, fingerprint, attempt: 1 };
						const attempt = previous.attempt + 1;
						tx.run(
							"UPDATE records SET version = version + 1, data = ? WHERE kind = 'command' AND id = ?",
							[JSON.stringify({ ...previous, attempt }), key],
						);
						return {
							key,
							fingerprint: previous.fingerprint,
							attempt,
							previous: { row: previous.row },
						};
					},
					handle: ({ previous }) => previous.row,
				},
				effects: [
					{
						effect: payment,
						input: ({ row }) => ({
							id: `payment:${row.id}`,
							snapshot: { orderId: row.id, amount: row.amount },
						}),
						onResult: {
							command: ({ input, operation, outcome }) => ({
								input,
								id: operation.snapshot.orderId,
								event:
									outcome.status === "succeeded"
										? "paymentSucceeded"
										: "paymentFailed",
								actor: { id: "provider" },
							}),
						},
					},
				],
				ensures: { amountPreserved: ({ before, after }) => before.amount === after.amount },
			},
			paymentUncertain: {
				from: ["paymentPending", "paymentUncertain"],
				to: "paymentUncertain",
			},
			paymentSucceeded: { from: ["paymentPending", "paymentUncertain"], to: "paid" },
			paymentFailed: { from: ["paymentPending", "paymentUncertain"], to: "paymentFailed" },
		},
	});
	async function request(id: string, key: string) {
		const row = await transaction(db, (tx) =>
			orders.send({
				input: tx,
				id,
				event: "requestPayment",
				actor: { id: "customer" },
				idempotencyKey: key,
			}),
		);
		return { row, jobs: [{ id: `payment:${row.id}` }] };
	}
	return { request, payment, orders };
}

export async function runExample() {
	const db = new Database(":memory:");
	db.exec(
		"CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL, amount INTEGER NOT NULL)",
	);
	db.exec(
		"CREATE TABLE records (kind TEXT, id TEXT, version INTEGER, data TEXT, PRIMARY KEY (kind, id))",
	);
	db.run("INSERT INTO orders VALUES ('42', 'pending', 5000)");
	const receipts = new Map<string, EffectOutcome<string>>();
	let chargeAttempts = 0;
	const charges: PaymentInput[] = [];
	const provider: Provider = {
		charge: async (input, key) => {
			chargeAttempts++;
			const existing = receipts.get(key);
			if (existing) return existing;
			charges.push(input);
			receipts.set(key, { status: "succeeded", value: "receipt-42" });
			throw new Error("Response lost after the provider accepted the payment");
		},
		find: async (key) => receipts.get(key) ?? { status: "absent" },
	};
	const application = createPaymentExample(db, provider);
	const first = await application.request("42", "request-42");
	await application.request("42", "request-42");
	const job = first.jobs[0];
	if (!job) throw new Error("Missing committed job");
	const uncertain = await application.payment.send({ id: job.id, machine: application.orders });
	if (uncertain.status === "uncertain") {
		await transaction(db, (tx) =>
			application.orders.send({
				input: tx,
				id: "42",
				event: "paymentUncertain",
				actor: { id: "provider" },
			}),
		);
	}
	const waiting = db
		.query<{ status: string }, []>("SELECT status FROM orders WHERE id = '42'")
		.get()?.status;
	const worker = createPaymentExample(db, provider);
	const recovered = await worker.payment.send({ id: job.id, machine: worker.orders });
	await worker.payment.send({ id: job.id, machine: worker.orders });
	const status = db
		.query<{ status: string }, []>("SELECT status FROM orders WHERE id = '42'")
		.get()?.status;
	db.close();
	return {
		uncertain: uncertain.status,
		waiting,
		recovered: recovered.status,
		status,
		chargeAttempts,
		charges,
	};
}

if (import.meta.main) console.log(await runExample());
