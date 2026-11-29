import { defineMachine } from "../src/index.js";
type Transaction = { readonly kind: "test" };
type Row = { id: string; status: string; reviewedBy: string; count: number };
declare const database: {
	lock(tx: Transaction, id: string): Promise<Row | undefined>;
	save(
		tx: Transaction,
		id: string,
		row: Readonly<Row>,
		from: string,
		to: string,
		patch: Readonly<Partial<Row>> | undefined,
	): Promise<Row | undefined>;
};
const machine = defineMachine({
	name: "request",
	key: "id",
	state: "status",
	states: ["pending", "approved", "rejected"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	input: (input: { reviewer: string }) => input,
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			patch: ({ row, input, tx }) => {
				const id: string = row.id;
				const transaction: Transaction = tx;
				void transaction;
				return { reviewedBy: input.reviewer || id };
			},
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});
async function check(tx: Transaction) {
	const row = await machine.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		input: { reviewer: "me" },
	});
	const status: "approved" = row.status;
	const count: number = row.count;
	void status;
	void count;
	await machine.send(tx, {
		id: "request",
		// @ts-expect-error Unknown event.
		event: "other",
		actor: { id: "me" },
		input: { reviewer: "me" },
	});
	await machine.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error Incorrect input.
		input: { reviewer: 3 },
	});
	await machine.send(tx, {
		// @ts-expect-error Incorrect identity type.
		id: 1,
		event: "approve",
		actor: { id: "me" },
		input: { reviewer: "me" },
	});
}
void check;
defineMachine({
	name: "protected",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			// @ts-expect-error Cannot patch identity.
			patch: () => ({ id: "other" }),
		},
	},
});
const custom = defineMachine({
	name: "custom",
	key: "reference",
	state: "phase",
	states: ["ready", "done"],
	lock: (_tx: Transaction, id: number) => ({
		reference: id,
		phase: "ready" as string,
		amount: 3,
	}),
	save: ({ row, to }) => ({ ...row, phase: to }),
	events: { finish: { from: ["ready"], to: "done" } },
});
async function customCheck(tx: Transaction) {
	const row = await custom.send(tx, { id: 42, event: "finish", actor: { id: "me" } });
	const phase: "done" = row.phase;
	const amount: number = row.amount;
	void phase;
	void amount;
}
void customCheck;
