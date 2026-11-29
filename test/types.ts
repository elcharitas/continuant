// Compile-only fixtures verify inference and expected diagnostics.
import { defineMachine } from "../src/index.js";
type Transaction = { readonly kind: "test" };
type Row = { id: string; status: string; reviewedBy: string; count: number };
// Declarations keep these checks independent of a database driver.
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

type Entry = { verb: "approved"; subject: string; performedBy: string };
const audited = defineMachine({
	name: "audited",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	audit: (_context: { tx: Transaction; entry: Entry }) => {},
	events: { approve: { from: ["pending"], to: "approved" } },
});
// Invalid builders must not widen the writer's accepted payload.
async function auditTypes(tx: Transaction) {
	const result = await audited.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		auditEntry: ({ row, event, to, actor }) => {
			const destination: "approved" = row.status;
			const name: "approve" = event;
			const target: "approved" = to;
			void destination;
			void name;
			void target;
			return { verb: "approved", subject: row.id, performedBy: actor.id };
		},
	});
	const destination: "approved" = result.status;
	void destination;
	await audited.send(tx, { id: "request", event: "approve", actor: { id: "me" } });
	await audited.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error The hook requires a string performer.
		auditEntry: ({ row }) => ({ verb: "approved", subject: row.id, performedBy: 123 }),
	});
	await audited.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error Required hook fields cannot be omitted.
		auditEntry: ({ row }) => ({ verb: "approved", subject: row.id }),
	});
	await audited.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error The builder cannot widen the hook's literal type.
		auditEntry: ({ row }) => ({ verb: "deleted", subject: row.id, performedBy: "me" }),
	});
	await audited.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		auditEntry: async ({ row }) => ({ verb: "approved", subject: row.id, performedBy: "me" }),
	});
	await custom.send(tx, {
		id: 42,
		event: "finish",
		actor: { id: "me" },
		// @ts-expect-error A machine without an audit hook has no entry contract.
		auditEntry: () => ({ subject: "x" }),
	});
}
void auditTypes;

// Audit payloads do not require a shared object structure.
const scalarAudit = defineMachine({
	name: "scalar",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	audit: (_context: { tx: Transaction; entry: string }) => {},
	events: { approve: { from: ["pending"], to: "approved" } },
});
async function scalarTypes(tx: Transaction) {
	await scalarAudit.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		auditEntry: ({ row }) => row.id,
	});
}
void scalarTypes;

function writeTypedAudit(_context: { tx: Transaction; entry: Entry }) {
	return { saved: true };
}
const existingWriter = defineMachine({
	name: "existing-writer",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	audit: writeTypedAudit,
	events: { approve: { from: ["pending"], to: "approved" } },
});
async function writerTypes(tx: Transaction) {
	await existingWriter.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		auditEntry: ({ row }) => ({ verb: "approved", subject: row.id, performedBy: "me" }),
	});
	await existingWriter.send(tx, {
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error An existing writer also constrains the builder.
		auditEntry: () => ({ verb: "approved", subject: "request", performedBy: 3 }),
	});
}
void writerTypes;
