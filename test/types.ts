// Compile-only fixtures verify inference and expected diagnostics.
// Run through typecheck; bun test does not execute this file.
// An unused expect-error fails if invalid usage is accepted.
import type { Context, SaveContext } from "../src/index.js";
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
// Verify lock-derived types and protected transition fields.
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

// Creation narrows absence before writes and rows after writes.
const lifecycle = defineMachine({
	name: "lifecycle",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	input: (value: { reviewer: string }) => value,
	create: ({ tx, id, row, from, to, input, patch }) => {
		const absent: undefined = row;
		const source: null = from;
		const transaction: Transaction = tx;
		void absent;
		void source;
		void transaction;
		void patch;
		return { id, status: to, reviewedBy: input.reviewer, count: 0 };
	},
	authorize: ({ row, from }) => {
		const maybe: Readonly<Row> | undefined = row;
		if (from === null) {
			const absent: undefined = row;
			void absent;
		} else {
			const id: string = row.id;
			void id;
		}
		const source: "pending" | "approved" | null = from;
		void maybe;
		void source;
		// @ts-expect-error A lifecycle can receive absence.
		const id: string = row.id;
		void id;
	},
	observe: async ({ tx, id, input, actor, now }) => {
		const transaction: Transaction = tx;
		void transaction;
		void id;
		void input;
		void actor;
		void now;
		return { exists: true, status: "pending" as string | null, total: 2 };
	},
	invariants: {
		valid: (observed) => observed.total >= 0,
	},
	audit: (_context: { tx: Transaction; entry: Entry }) => {},
	events: {
		create: {
			from: [null],
			to: "pending",
			guard: ({ row, from }) => {
				const absent: undefined = row;
				const source: null = from;
				void absent;
				void source;
			},
			writeRelated: ({ row, from, to }) => {
				const status: "pending" = row.status;
				const source: null = from;
				const target: "pending" = to;
				void status;
				void source;
				void target;
			},
			ensures: {
				created: ({ before, after, row, input, from, to }) => {
					const status: "pending" = row.status;
					const source: null = from;
					const target: "pending" = to;
					void status;
					void source;
					void target;
					void input;
					return !before.exists && after.exists;
				},
			},
		},
		approve: {
			from: ["pending"],
			to: "approved",
			patch: ({ row, from }) => {
				const id: string = row.id;
				const source: "pending" = from;
				void id;
				void source;
				return { count: row.count + 1 };
			},
			ensures: {
				approved: ({ before, after, row }) => {
					const status: "approved" = row.status;
					void status;
					return after.total === before.total;
				},
			},
		},
	},
});
// Send preserves event literals in results and audit builders.
async function lifecycleTypes(tx: Transaction) {
	const row = await lifecycle.send(tx, {
		id: "new",
		event: "create",
		input: { reviewer: "me" },
		actor: { id: "me" },
		auditEntry: ({ row, from, to, event }) => {
			const status: "pending" = row.status;
			const source: null = from;
			const target: "pending" = to;
			const name: "create" = event;
			void status;
			void source;
			void target;
			void name;
			return { verb: "approved", subject: row.id, performedBy: "me" };
		},
	});
	const status: "pending" = row.status;
	void status;
	lifecycle.graph.next(null, "create");
	// @ts-expect-error No absence state on an existing-only machine.
	machine.graph.next(null, "approve");
}
void lifecycleTypes;

// Missing lifecycle callbacks must fail at definition time.
// @ts-expect-error Absence transitions require create.
defineMachine({
	name: "missing-create",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	events: { create: { from: [null], to: "pending" } },
});
defineMachine({
	name: "missing-observe",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	// @ts-expect-error Global invariants require observe.
	invariants: { valid: () => true },
	events: { edit: { from: ["pending"], to: "pending" } },
});
defineMachine({
	name: "missing-event-observe",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	events: {
		edit: {
			from: ["pending"],
			to: "pending",
			// @ts-expect-error Event postconditions require observe.
			ensures: { valid: () => true },
		},
	},
});

// Existing typed callbacks remain valid inference sources.
const explicitObserver = (_context: { tx: Transaction; id: string }) => ({ total: 1 });
const explicitPredicate = (value: Readonly<{ total: number }>) => value.total >= 0;
defineMachine({
	name: "typed-observer",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	observe: explicitObserver,
	invariants: { valid: explicitPredicate },
	events: { edit: { from: ["pending"], to: "pending" } },
});
defineMachine({
	name: "readonly-observer",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	observe: () => ({ total: 1 }),
	invariants: {
		valid: (value) => {
			// @ts-expect-error Predicates cannot assign observed fields.
			value.total = 2;
			return value.total >= 0;
		},
	},
	events: {
		edit: {
			from: ["pending"],
			to: "pending",
			ensures: {
				unchanged: ({ before, after }) => {
					// @ts-expect-error The before facts are readonly.
					before.total = 2;
					// @ts-expect-error The after facts are readonly.
					after.total = 2;
					return after.total === before.total;
				},
			},
		},
	},
});
// Consumer annotations must not invent facts or allow async checks.
const checkedBase = {
	name: "checked-types",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: (context: SaveContext<Row, Transaction, string, "pending">) =>
		database.save(context.tx, context.id, context.row, context.from, context.to, context.patch),
	events: { edit: { from: ["pending"], to: "pending" } },
} as const;
const badInvariantAnnotation = {
	...checkedBase,
	observe: explicitObserver,
	invariants: { valid: (value: { total: number; missing: boolean }) => value.missing },
};
// @ts-expect-error An annotation cannot invent additional facts.
defineMachine(badInvariantAnnotation);
const badEnsuresAnnotation = {
	...checkedBase,
	observe: explicitObserver,
	events: {
		edit: {
			...checkedBase.events.edit,
			ensures: {
				valid: ({ after }: { after: { total: number; missing: boolean } }) => after.missing,
			},
		},
	},
};
// @ts-expect-error Event checks cannot widen the observed shape.
defineMachine(badEnsuresAnnotation);
const asyncInvariant = {
	...checkedBase,
	observe: () => true,
	invariants: { valid: async () => true },
};
// @ts-expect-error Predicates must return boolean synchronously.
defineMachine(asyncInvariant);
const asyncEnsures = {
	...checkedBase,
	observe: () => true,
	events: { edit: { ...checkedBase.events.edit, ensures: { valid: async () => true } } },
};
// @ts-expect-error Postconditions must return boolean synchronously.
defineMachine(asyncEnsures);
defineMachine({
	name: "wrong-create-row",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	// @ts-expect-error Create cannot widen the row inferred from lock.
	create: ({ id, to }) => ({ id, status: to }),
	events: { create: { from: [null], to: "pending" } },
});
defineMachine({
	name: "array-observation",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save(tx, id, row, from, to, patch),
	observe: () => [1, 2],
	invariants: {
		valid: (values) => {
			// @ts-expect-error Observation arrays are readonly in checks.
			values.push(3);
			return values.length > 0;
		},
	},
	events: { edit: { from: ["pending"], to: "pending" } },
});

// Public Context remains extendable for existing consumers.
interface ExtendedContext<Value>
	extends Context<Value, undefined, Transaction, string, "pending" | "approved"> {
	readonly custom: string;
}
declare const extended: ExtendedContext<Row>;
const existingId: string = extended.row.id;
void existingId;
