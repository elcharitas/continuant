// Compile-only fixtures verify inference and expected diagnostics.
// Run through typecheck; bun test does not execute this file.
// An unused expect-error fails if invalid usage is accepted.
import type { EffectRecord, EffectStorage } from "../src/effects.js";
import { defineDurableEffect } from "../src/effects.js";
import type {
	Context,
	IdempotencyContext,
	IdentifiedExecution,
	QueryAuthorizationContext,
	QueryContext,
	SaveContext,
} from "../src/index.js";
import { defineMachine } from "../src/index.js";

type Transaction = { readonly kind: "test" };
type Row = { id: string; status: string; reviewedBy: string; count: number };
// Declarations keep these checks independent of a database driver.
declare const database: {
	lock(context: { tx: Transaction; id: string }): Promise<Row | undefined>;
	save(context: {
		tx: Transaction;
		id: string;
		row: Readonly<Row>;
		from: string;
		to: string;
		patch: Readonly<Partial<Row>> | undefined;
	}): Promise<Row | undefined>;
};
// Verify lock-derived types and protected transition fields.
const machine = defineMachine({
	name: "request",
	key: "id",
	state: "status",
	states: ["pending", "approved", "rejected"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	const row = await machine.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		input: { reviewer: "me" },
	});
	const status: "approved" = row.status;
	const count: number = row.count;
	void status;
	void count;
	await machine.send({
		tx: tx,
		id: "request",
		// @ts-expect-error Unknown event.
		event: "other",
		actor: { id: "me" },
		input: { reviewer: "me" },
	});
	await machine.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error Incorrect input.
		input: { reviewer: 3 },
	});
	await machine.send({
		tx: tx,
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	lock: ({ tx: _tx, id }: { tx: Transaction; id: number }) => ({
		reference: id,
		phase: "ready" as string,
		amount: 3,
	}),
	save: ({ row, to }) => ({ ...row, phase: to }),
	events: { finish: { from: ["ready"], to: "done" } },
});
async function customCheck(tx: Transaction) {
	const row = await custom.send({ tx: tx, id: 42, event: "finish", actor: { id: "me" } });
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	audit: (_context: { tx: Transaction; entry: Entry }) => {},
	events: { approve: { from: ["pending"], to: "approved" } },
});
// Invalid builders must not widen the writer's accepted payload.
async function auditTypes(tx: Transaction) {
	const result = await audited.send({
		tx: tx,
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
	await audited.send({ tx: tx, id: "request", event: "approve", actor: { id: "me" } });
	await audited.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error The hook requires a string performer.
		auditEntry: ({ row }) => ({ verb: "approved", subject: row.id, performedBy: 123 }),
	});
	await audited.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error Required hook fields cannot be omitted.
		auditEntry: ({ row }) => ({ verb: "approved", subject: row.id }),
	});
	await audited.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error The builder cannot widen the hook's literal type.
		auditEntry: ({ row }) => ({ verb: "deleted", subject: row.id, performedBy: "me" }),
	});
	await audited.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		auditEntry: async ({ row }) => ({ verb: "approved", subject: row.id, performedBy: "me" }),
	});
	await custom.send({
		tx: tx,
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	audit: (_context: { tx: Transaction; entry: string }) => {},
	events: { approve: { from: ["pending"], to: "approved" } },
});
async function scalarTypes(tx: Transaction) {
	await scalarAudit.send({
		tx: tx,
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	audit: writeTypedAudit,
	events: { approve: { from: ["pending"], to: "approved" } },
});
async function writerTypes(tx: Transaction) {
	await existingWriter.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		auditEntry: ({ row }) => ({ verb: "approved", subject: row.id, performedBy: "me" }),
	});
	await existingWriter.send({
		tx: tx,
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	const row = await lifecycle.send({
		tx: tx,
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	events: { create: { from: [null], to: "pending" } },
});
defineMachine({
	name: "missing-observe",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
		database.save({
			tx: context.tx,
			id: context.id,
			row: context.row,
			from: context.from,
			to: context.to,
			patch: context.patch,
		}),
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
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

// Query producers retain native, input, access, and result types.
const queryAccess = ({ tx, actor }: { tx: Transaction; actor: { id: string } }) => {
	const native: "test" = tx.kind;
	void native;
	return { userId: actor.id, allowed: true };
};
const readers = defineMachine({
	name: "readers",
	queries: {
		list: {
			input: (value: { limit: number }) => value.limit,
			authorize: queryAccess,
			read: ({ tx, input, access }) => {
				const native: Transaction = tx;
				const limit: number = input;
				const userId: string = access.userId;
				void native;
				void limit;
				return [{ id: userId }];
			},
		},
		find: {
			input: (value: string) => ({ id: value }),
			authorize: queryAccess,
			read: async ({ input, access }) =>
				input.id === access.userId ? { id: input.id } : undefined,
		},
		public: {
			read: ({ tx, input, access }: QueryContext<Transaction>) => {
				const absentInput: undefined = input;
				const absentAccess: undefined = access;
				void absentInput;
				void absentAccess;
				return tx.kind;
			},
		},
	},
});
async function queryTypes(tx: Transaction) {
	const rows: { id: string }[] = await readers.query({
		tx: tx,
		query: "list",
		actor: { id: "me" },
		input: { limit: 10 },
	});
	const row: { id: string } | undefined = await readers.query({
		tx: tx,
		query: "find",
		actor: { id: "me" },
		input: "me",
	});
	const publicValue: "test" = await readers.query({
		tx: tx,
		query: "public",
		actor: { id: "me" },
	});
	void rows;
	void row;
	void publicValue;
	// @ts-expect-error Each query keeps its own input type.
	readers.query({ tx: tx, query: "find", actor: { id: "me" }, input: { limit: 10 } });
	// @ts-expect-error Parsed input cannot replace raw command input.
	readers.query({ tx: tx, query: "list", actor: { id: "me" }, input: 10 });
	// @ts-expect-error Query names cannot widen from a command.
	readers.query({ tx: tx, query: "missing", actor: { id: "me" } });
	// @ts-expect-error Public queries require the native transaction.
	readers.query({ tx: {}, query: "public", actor: { id: "me" } });
	// @ts-expect-error Query-only machines expose no mutation method.
	readers.send({ tx: tx, id: "x", event: "approve", actor: { id: "me" } });
	// @ts-expect-error Missing input remains a compile error.
	readers.query({ tx: tx, query: "find", actor: { id: "me" } });
	// @ts-expect-error Queries without a parser have no input contract.
	readers.query({ tx: tx, query: "public", actor: { id: "me" }, input: 1 });
}
void queryTypes;

// Producer contexts support inline dependent result checks.
const checkedReaders = defineMachine({
	name: "checked-readers",
	queries: {
		list: {
			input: (value: { limit: number }) => value.limit,
			authorize: queryAccess,
			read: ({
				tx,
				input,
				access,
			}: QueryContext<Transaction, number, ReturnType<typeof queryAccess>>) => {
				void tx;
				void input;
				return [{ id: access.userId }];
			},
			ensures: {
				bounded: ({ result, input, access }) => {
					const id: string | undefined = result[0]?.id;
					void id;
					void access;
					// @ts-expect-error Result arrays are readonly in predicates.
					result.push({ id: "no" });
					return result.length <= input;
				},
			},
		},
	},
});
async function checkedQueryTypes(tx: Transaction) {
	const rows: { id: string }[] = await checkedReaders.query({
		tx: tx,
		query: "list",
		input: { limit: 2 },
		actor: { id: "me" },
	});
	void rows;
}
void checkedQueryTypes;

// Query consumers cannot widen producer contracts.
const checkedQueryBase = {
	name: "bad-query-contracts",
	queries: {
		list: {
			input: (value: { limit: number }) => value.limit,
			authorize: queryAccess,
			read: ({
				access,
			}: QueryContext<Transaction, number, ReturnType<typeof queryAccess>>) => [
				{ id: access.userId },
			],
		},
	},
};
const inventedQueryResult = {
	...checkedQueryBase,
	queries: {
		list: {
			...checkedQueryBase.queries.list,
			ensures: {
				valid: ({ result }: { result: readonly { id: string; secret: string }[] }) =>
					result.length > 0,
			},
		},
	},
};
// @ts-expect-error A result predicate cannot invent selected fields.
defineMachine(inventedQueryResult);
const inventedQueryAccess = {
	...checkedQueryBase,
	queries: {
		list: {
			...checkedQueryBase.queries.list,
			read: (
				_context: QueryContext<
					Transaction,
					number,
					ReturnType<typeof queryAccess> & { admin: true }
				>,
			) => 1,
		},
	},
};
// @ts-expect-error Readers cannot widen authorized access.
defineMachine(inventedQueryAccess);
const wrongAuthorizedInput = {
	...checkedQueryBase,
	queries: {
		list: {
			...checkedQueryBase.queries.list,
			authorize: (_context: { tx: Transaction; input: string }) => ({
				userId: "me",
				allowed: true,
			}),
		},
	},
};
// @ts-expect-error Authorizers receive the parser's actual output.
defineMachine(wrongAuthorizedInput);
const asyncQueryCheck = {
	...checkedQueryBase,
	queries: { list: { ...checkedQueryBase.queries.list, ensures: { valid: async () => true } } },
};
// @ts-expect-error Query result checks must be synchronous booleans.
defineMachine(asyncQueryCheck);
const nonbooleanQueryCheck = {
	...checkedQueryBase,
	queries: { list: { ...checkedQueryBase.queries.list, ensures: { valid: () => "yes" } } },
};
// @ts-expect-error Truthy strings are not query result predicates.
defineMachine(nonbooleanQueryCheck);
const missingQueryReader = {
	name: "missing-reader",
	queries: { list: { input: (value: number) => value } },
};
// @ts-expect-error Every named query requires a reader.
defineMachine(missingQueryReader);
const wrongMixedTransaction = {
	...checkedBase,
	queries: {
		list: {
			authorize: (_context: { tx: { other: true } }) => true,
			read: () => 1,
		},
	},
};
// @ts-expect-error Queries cannot widen the lock transaction.
defineMachine(wrongMixedTransaction);

// Optional results remain narrowable in readonly result checks.
const optionalQuery = defineMachine({
	name: "optional-query",
	queries: {
		find: {
			input: (id: string) => id,
			read: ({ input }: QueryContext<Transaction, string>) =>
				input ? { id: input } : undefined,
			ensures: {
				identity: ({ result, input }) => result === undefined || result.id === input,
			},
		},
	},
});
void optionalQuery;

// Inline access producers can use an explicit native context.
const inlineAccessMachine = defineMachine({
	...checkedBase,
	queries: {
		find: {
			authorize: ({ tx, actor }: QueryAuthorizationContext<Transaction, undefined>) => ({
				id: actor.id,
				kind: tx.kind,
			}),
			read: ({ access }) => access.id,
		},
	},
});
void inlineAccessMachine;

// Idempotency preserves native callbacks and event-specific results.
const idempotent = defineMachine({
	name: "idempotent",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	input: (value: { note: string }) => value,
	save: ({ row, to, idempotency }) => {
		if (!idempotency) throw new Error("Missing identity");
		const attempt: number = idempotency.attempt;
		const retry: boolean = idempotency.isRetry;
		void attempt;
		void retry;
		return { ...row, status: to };
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			authorize: ({ from, row }) => {
				const actual: "pending" | "approved" | null = from;
				const maybe: Readonly<Row> | undefined = row;
				void actual;
				void maybe;
			},
			guard: ({ from, row }) => {
				const source: "pending" = from;
				const exists: string = row.id;
				void source;
				void exists;
			},
			idempotency: {
				identify: ({ tx, id, key, fingerprint, input }) => {
					const native: Transaction = tx;
					const identity: string = id;
					void identity;
					const note: string = input.note;
					void native;
					void note;
					return { key, fingerprint, attempt: 1 };
				},
				handle: ({ previous }) => {
					const destination: "approved" = previous.row.status;
					void destination;
					return previous.row;
				},
			},
		},
	},
});
async function idempotencyTypes(tx: Transaction) {
	const result = await idempotent.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		input: { note: "approved" },
		idempotencyKey: "command-1",
	});
	const destination: "approved" = result.status;
	void destination;
	// @ts-expect-error Enabled events require a command identity.
	idempotent.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		input: { note: "ok" },
	});
	machine.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "me" },
		input: { reviewer: "me" },
		// @ts-expect-error Ordinary events do not accept idempotency keys.
		idempotencyKey: "ignored",
	});
}
void idempotencyTypes;

// Existing explicitly narrowed event authorizers remain accepted.
defineMachine({
	name: "existing-authorization",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			authorize: ({ from }) => {
				const source: "pending" = from;
				void source;
			},
		},
	},
});

const mixedIdempotency = defineMachine({
	name: "mixed-idempotency",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to, idempotency }) => {
		const optional: number | undefined = idempotency?.attempt;
		void optional;
		return { ...row, status: to };
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				identify: ({ key, fingerprint }) => ({ key, fingerprint, attempt: 1 }),
			},
		},
		ordinary: { from: ["pending"], to: "approved" },
	},
});
async function mixedIdempotencyTypes(tx: Transaction) {
	mixedIdempotency.send({ tx: tx, id: "x", event: "ordinary", actor: { id: "me" } });
	mixedIdempotency.send({
		tx: tx,
		id: "x",
		event: "approve",
		actor: { id: "me" },
		idempotencyKey: "key",
	});
	// @ts-expect-error Enabled events still require their key.
	mixedIdempotency.send({ tx: tx, id: "x", event: "approve", actor: { id: "me" } });
	mixedIdempotency.send({
		tx: tx,
		id: "x",
		event: "ordinary",
		actor: { id: "me" },
		// @ts-expect-error A normal sibling must not accept ignored keys.
		idempotencyKey: "key",
	});
}
void mixedIdempotencyTypes;

defineMachine({
	name: "wrong-idempotency-result",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				identify: ({ key, fingerprint }) => ({ key, fingerprint, attempt: 1 }),
				// @ts-expect-error A handler cannot widen the event destination.
				handle: () => ({ id: "x", status: "pending", reviewedBy: "me", count: 1 }),
			},
		},
	},
});

// Explicit type arguments must not prohibit enabled command keys.
const explicitlyIdempotent = defineMachine<
	Transaction,
	string,
	Row,
	undefined,
	"id",
	"status",
	readonly ["pending", "approved"],
	{ approve: readonly ["pending"]; ordinary: readonly ["pending"] },
	{ approve: "approved"; ordinary: "approved" }
>({
	name: "explicit-idempotency",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				identify: ({ key, fingerprint }) => ({ key, fingerprint, attempt: 1 }),
				handle: ({ previous }) => previous.row,
			},
		},
		ordinary: { from: ["pending"], to: "approved" },
	},
});
async function explicitlyIdempotentTypes(tx: Transaction) {
	const row = await explicitlyIdempotent.send({
		tx: tx,
		id: "x",
		event: "approve",
		actor: { id: "me" },
		idempotencyKey: "key",
	});
	const destination: "approved" = row.status;
	void destination;
	explicitlyIdempotent.send({ tx: tx, id: "x", event: "ordinary", actor: { id: "me" } });
}
void explicitlyIdempotentTypes;

// Observed machines also support explicit generic annotations.
const explicitlyObserved = defineMachine<
	Transaction,
	string,
	Row,
	undefined,
	"id",
	"status",
	readonly ["pending", "approved"],
	{ approve: readonly ["pending"] },
	{ approve: "approved" },
	never,
	{ total: number }
>({
	name: "explicit-observed-idempotency",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	observe: ({ tx }) => {
		const native: Transaction = tx;
		void native;
		return { total: 1 };
	},
	invariants: { valid: (observation) => observation.total > 0 },
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				identify: ({ key, fingerprint }) => ({ key, fingerprint, attempt: 1 }),
				handle: ({ previous }) => previous.row,
			},
		},
	},
});
async function explicitlyObservedTypes(tx: Transaction) {
	const result = await explicitlyObserved.send({
		tx: tx,
		id: "x",
		event: "approve",
		actor: { id: "me" },
		idempotencyKey: "key",
	});
	const destination: "approved" = result.status;
	void destination;
	explicitlyObserved.send({
		tx: tx,
		id: "x",
		event: "approve",
		actor: { id: "me" },
		// @ts-expect-error Explicit generics still constrain key values.
		idempotencyKey: 42,
	});
}
void explicitlyObservedTypes;

const idempotentCreation = defineMachine({
	name: "idempotent-creation-types",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	create: ({ id, to, idempotency }) => {
		const destination: "pending" | "approved" = to;
		if (idempotency) {
			const metadata: IdempotencyContext = idempotency;
			// @ts-expect-error Writer metadata is immutable.
			metadata.attempt = 2;
		}
		return { id, status: destination, count: 0, reviewedBy: "" };
	},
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
			idempotency: {
				identify: ({ id, key, fingerprint, tx }) => {
					const transaction: Transaction = tx;
					const identity: string = id;
					void transaction;
					void identity;
					return { key, fingerprint, attempt: 1 };
				},
				handle: ({ previous, isRetry }) => {
					const destination: "pending" = previous.row.status;
					const retry: boolean = isRetry;
					void destination;
					void retry;
					// @ts-expect-error Previous rows are borrowed and immutable.
					previous.row.count++;
					return previous.row;
				},
			},
		},
	},
});
async function creationIdempotencyTypes(tx: Transaction) {
	const result = await idempotentCreation.send({
		tx: tx,
		id: "new",
		event: "create",
		actor: { id: "actor" },
		idempotencyKey: "create-command",
	});
	const destination: "pending" = result.status;
	void destination;
	// @ts-expect-error Creation also requires its command identity.
	idempotentCreation.send({ tx: tx, id: "new", event: "create", actor: { id: "actor" } });
}
void creationIdempotencyTypes;

function identifiedExecutionTypes(row: Row) {
	const valid: IdentifiedExecution<Row> = {
		key: "key",
		fingerprint: "fp",
		attempt: 1,
		previous: { row },
	};
	// @ts-expect-error Attempt counters cannot be strings.
	const wrongAttempt: IdentifiedExecution<Row> = { key: "key", fingerprint: "fp", attempt: "1" };
	// @ts-expect-error Identification must retain the computed fingerprint.
	const missingFingerprint: IdentifiedExecution<Row> = { key: "key", attempt: 1 };
	const wrongPrevious: IdentifiedExecution<Row> = {
		key: "key",
		fingerprint: "fp",
		attempt: 1,
		// @ts-expect-error A previous result must be a complete row.
		previous: { row: { id: "x" } },
	};
	void valid;
	void wrongAttempt;
	void missingFingerprint;
	void wrongPrevious;
}
void identifiedExecutionTypes;

const permissionOnlyQuery = defineMachine({
	name: "permission-only-query",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	observe: () => ({ valid: true }),
	invariants: { valid: (facts) => facts.valid },
	events: { approve: { from: ["pending"], to: "approved" } },
	queries: {
		find: {
			input: (id: string) => id,
			authorize: ({ actor }) => {
				if (actor.id !== "reviewer") throw new Error("Forbidden");
			},
			read: ({ tx, input, access }) => {
				const absent: undefined = access;
				void absent;
				return database.lock({ tx, id: input });
			},
		},
	},
});
async function permissionOnlyQueryTypes(tx: Transaction) {
	const row = await permissionOnlyQuery.query({
		tx: tx,
		query: "find",
		input: "request",
		actor: { id: "reviewer" },
	});
	const found: Row | undefined = row;
	void found;
	await permissionOnlyQuery.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "reviewer" },
	});
}
void permissionOnlyQueryTypes;

declare const effectStore: EffectStorage<Transaction, { amount: number }, string>;
const generatedEffect = defineDurableEffect({
	name: "payment",
	...effectStore,
	input: (value) => value,
	leaseMs: 100,
	maximumIdempotencyAgeMs: 1000,
	handle: () => ({ status: "succeeded", value: "receipt" }),
	reconcile: () => ({ status: "absent" }),
});
function generatedEffectTypes(tx: Transaction) {
	// @ts-expect-error Effects are executed through machine declarations.
	generatedEffect.prepare(tx, { id: "payment-1", snapshot: { amount: 60 } });
	// @ts-expect-error Effects have no public run method.
	generatedEffect.run("payment-1");
}
void generatedEffectTypes;

const effectRows = new Map<
	string,
	EffectRecord<{ orderId: string; amount: number }, { receipt: string }>
>();
const inferredPayment = defineDurableEffect({
	name: "inferred-payment",
	input: (value) => value,
	leaseMs: 100,
	maximumIdempotencyAgeMs: 1000,
	load: ({ tx, id }: { tx?: Transaction; id: string }) => {
		const kind: "test" | undefined = tx?.kind;
		void kind;
		return effectRows.get(id);
	},
	create: ({ tx, row }) => {
		const kind: "test" = tx.kind;
		const amount: number = row.snapshot.amount;
		void kind;
		void amount;
		return row;
	},
	save: async ({ id, version, row, apply }) => {
		const identity: string = id;
		const revision: number = version;
		void identity;
		void revision;
		await apply?.({ tx: { kind: "test" } });
		return row;
	},
	handle: ({ input: snapshot }) => {
		const order: string = snapshot.orderId;
		// @ts-expect-error The snapshot has no currency field.
		snapshot.currency;
		return { status: "succeeded", value: { receipt: order } };
	},
	reconcile: () => ({ status: "absent" }),
});
function effectLifecycleTypes(tx: Transaction) {
	// @ts-expect-error Preparation is internal to machine execution.
	inferredPayment.prepare(tx, { id: "payment", snapshot: { orderId: "order", amount: 60 } });
	// @ts-expect-error Claims are private to the effect executor.
	inferredPayment.claim(tx, "payment");
	// @ts-expect-error Settlement is private to the effect executor.
	inferredPayment.settle(tx, {});
	// @ts-expect-error Run is internal to machine execution.
	inferredPayment.run("payment");
}
void effectLifecycleTypes;

defineDurableEffect({
	...effectStore,
	name: "legacy-completion",
	input: (value) => value,
	leaseMs: 100,
	maximumIdempotencyAgeMs: 1000,
	handle: () => ({ status: "succeeded", value: "receipt" }),
	reconcile: () => ({ status: "absent" }),
	// @ts-expect-error Outcome routing belongs to the event binding.
	complete: () => {},
});

const declarativeGood = defineMachine({
	name: "order",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ tx: _tx, id }: { tx: Transaction; id: string }) => ({
		id,
		status: "pending",
		amount: 60,
	}),
	save: ({ row, to }) => ({ ...row, status: to }),
	onTransitionSuccess: ({ row, effects }) => {
		const n: number = row.amount;
		void n;
		void effects;
		// @ts-expect-error Success hooks have no transaction.
		row.tx;
	},
	events: {
		finish: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					onResult: {
						command: ({ operation, outcome }) => {
							const amount: number = operation.snapshot.amount;
							if (outcome.status === "succeeded") {
								const receipt: string = outcome.value;
								void receipt;
							}
							void amount;
							return { id: operation.id, event: "finish", actor: { id: "provider" } };
						},
					},
					input: ({ row, to }) => {
						const status: "done" = to;
						void status;
						return { id: row.id, snapshot: { amount: row.amount } };
					},
				},
			],
		},
	},
});
// @ts-expect-error Declared effects require the dispatch hook.
const missingEffectDispatch = defineMachine({
	name: "order",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ tx: _tx, id }: { tx: Transaction; id: string }) => ({
		id,
		status: "pending",
		amount: 60,
	}),
	save: ({ row, to }) => ({ ...row, status: to }),
	events: {
		finish: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.amount } }),
				},
			],
		},
	},
});
const wrongEffectSnapshot = defineMachine({
	name: "order",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ tx: _tx, id }: { tx: Transaction; id: string }) => ({
		id,
		status: "pending",
		amount: 60,
	}),
	save: ({ row, to }) => ({ ...row, status: to }),
	onTransitionSuccess: () => {},
	events: {
		finish: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					// @ts-expect-error Input must match generatedEffect snapshot.
					input: ({ row }) => ({ id: row.id, snapshot: { amount: "bad" } }),
				},
			],
		},
	},
});
void declarativeGood;
void missingEffectDispatch;
void wrongEffectSnapshot;

const effectConfigWithoutDispatch = {
	name: "missing-variable-hook",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({
		tx,
		id,
		row,
		from,
		to,
		patch,
	}: SaveContext<Row, Transaction, string, "pending" | "approved">) =>
		database.save({ tx, id, row, from, to, patch }),
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }: { row: Row }) => ({
						id: row.id,
						snapshot: { amount: row.count },
					}),
				},
			],
		},
	},
} as const;
// @ts-expect-error Variable configs also require dispatch integration.
defineMachine(effectConfigWithoutDispatch);

const effectWithWrongTx = defineDurableEffect({
	name: "other-storage",
	input: (value) => value,
	leaseMs: 100,
	maximumIdempotencyAgeMs: 1000,
	load: (_context: { tx?: { wrong: true }; id: string }) =>
		undefined as EffectRecord<{ amount: number }, string> | undefined,
	create: ({ row }) => row,
	save: ({ row }) => row,
	handle: () => ({ status: "succeeded", value: "receipt" }),
	reconcile: () => ({ status: "absent" }),
});
defineMachine({
	name: "wrong-effect-transaction",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	onTransitionSuccess: () => {},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			effects: [
				{
					// @ts-expect-error Effect storage must accept the machine transaction.
					effect: effectWithWrongTx,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.count } }),
				},
			],
		},
	},
});

defineMachine({
	name: "observed-effect",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	input: (value: { amount: number }) => value,
	save: ({ tx, id, row, from, to, patch, input, actor, event, now }) => {
		const amount: number = input.amount;
		const person: string = actor.id;
		const command: "approve" = event;
		const timestamp: Date = now;
		void amount;
		void person;
		void command;
		void timestamp;
		return database.save({ tx, id, row, from, to, patch });
	},
	observe: () => ({ prepared: true }),
	onTransitionSuccess: ({ effects }) => {
		void effects;
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row, input, to }) => {
						const target: "approved" = to;
						const status: "approved" = row.status;
						void target;
						void status;
						return { id: row.id, snapshot: { amount: input.amount } };
					},
				},
			],
			ensures: { prepared: ({ after }) => after.prepared },
		},
	},
});

// @ts-expect-error Explicit generics cannot omit the dispatch hook.
defineMachine<Transaction, string, Row>({
	name: "explicit-effects",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	create: ({ id, to }) => ({ id, status: to, reviewedBy: "", count: 0 }),
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.count } }),
				},
			],
		},
	},
});

defineMachine({
	name: "replayed-effect-types",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	onTransitionSuccess: ({ effects }) => {
		void effects;
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: { identify: ({ key, fingerprint }) => ({ key, fingerprint, attempt: 1 }) },
			effects: [
				{
					effect: generatedEffect,
					input: ({ row, from }) => {
						const current: "pending" | "approved" = from;
						// @ts-expect-error A replay may load a different valid state.
						const original: "pending" = from;
						void current;
						void original;
						return { id: row.id, snapshot: { amount: row.count } };
					},
				},
				{
					effect: inferredPayment,
					input: ({ row }) => ({
						id: row.id,
						snapshot: { orderId: row.id, amount: row.count },
					}),
				},
			],
		},
	},
});

const mixedEventEffects = defineMachine({
	name: "mixed-event-effects",
	key: "id",
	state: "status",
	states: ["pending", "approved", "rejected"],
	input: (input: { amount: number } | undefined) => input,
	lock: database.lock,
	create: ({ id, to, input }) => ({ id, status: to, reviewedBy: "", count: input?.amount ?? 0 }),
	save: ({ tx, id, row, from, to, patch }) => database.save({ tx, id, row, from, to, patch }),
	observe: ({ tx, id }) => ({ amount: 60, kind: tx.kind, id }),
	invariants: { positive: ({ amount }) => amount > 0 },
	audit: ({ entry }: { tx: Transaction; entry: { event: string } }) => void entry,
	onTransitionSuccess: ({ effects }) => {
		void effects;
	},
	events: {
		open: { from: [null], to: "pending" },
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				identify: ({ key, fingerprint }) => ({ key, fingerprint, attempt: 1 }),
				handle: ({ previous }) => previous.row,
			},
			effects: [
				{
					effect: generatedEffect,
					input: ({ row, from, to, tx }) => {
						const current: "pending" | "approved" | "rejected" = from;
						const target: "approved" = to;
						const saved: "approved" = row.status;
						// @ts-expect-error Destination inference must not widen to any.
						const wrong: "rejected" = row.status;
						void wrong;
						const transaction: Transaction = tx;
						void current;
						void target;
						void saved;
						void transaction;
						return { id: row.id, snapshot: { amount: row.count } };
					},
				},
				{
					effect: inferredPayment,
					input: ({ row }) => ({
						id: row.id,
						snapshot: { orderId: row.id, amount: row.count },
					}),
				},
			],
			ensures: { amountPreserved: ({ before, after }) => before.amount === after.amount },
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});

async function mixedEventEffectTypes(tx: Transaction) {
	const row = await mixedEventEffects.send({
		tx: tx,
		id: "request",
		event: "approve",
		actor: { id: "reviewer" },
		idempotencyKey: "approval",
		auditEntry: ({ event }) => ({ event }),
	});
	const status: "approved" = row.status;
	void status;
	// @ts-expect-error Idempotent events still require a key.
	mixedEventEffects.send({ tx: tx, id: "request", event: "approve", actor: { id: "reviewer" } });
	mixedEventEffects.send({
		tx: tx,
		id: "request",
		event: "reject",
		actor: { id: "reviewer" },
		// @ts-expect-error Unrelated events cannot accept idempotency keys.
		idempotencyKey: "rejection",
	});
}
void mixedEventEffectTypes;

defineMachine({
	name: "mixed-invalid-effect-snapshot",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	onTransitionSuccess: ({ effects }) => {
		void effects;
	},
	events: {
		skip: { from: ["pending"], to: "approved" },
		approve: {
			from: ["pending"],
			to: "approved",
			effects: [
				{
					effect: generatedEffect,
					// @ts-expect-error Mixed events still check each effect snapshot.
					input: ({ row }) => ({ id: row.id, snapshot: { amount: "invalid" } }),
				},
			],
		},
	},
});

const checkedStoreQuery = defineMachine({
	name: "checked-store-query",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	events: { approve: { from: ["pending"], to: "approved" } },
	queries: {
		list: {
			read: ({ tx }: { tx: Transaction }) => {
				const native: "test" = tx.kind;
				void native;
				return [{ id: "request" }];
			},
			ensures: {
				visible: ({ result }) => {
					// @ts-expect-error Predicate results stay readonly.
					result.push({ id: "other" });
					// @ts-expect-error Reader output has no invented fields.
					result[0]?.missing;
					return result.every((row) => row.id.length > 0);
				},
			},
		},
	},
});
async function checkedStoreQueryTypes(tx: Transaction) {
	const rows: { id: string }[] = await checkedStoreQuery.query({
		tx: tx,
		query: "list",
		actor: { id: "reader" },
	});
	void rows;
}
void checkedStoreQueryTypes;

const routedTarget = defineMachine({
	name: "routed-target",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ tx: _tx, id }: { tx: Transaction; id: number }) => ({ id, status: "pending" }),
	save: ({ row, to }) => ({ ...row, status: to }),
	input: (value: { receipt: string }) => value,
	events: { confirm: { from: ["pending"], to: "done" } },
});
const routedSource = defineMachine({
	name: "routed-source",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ tx: _tx, id }: { tx: Transaction; id: string }) => ({
		id,
		status: "pending",
		amount: 60,
	}),
	save: ({ row, to }) => ({ ...row, status: to }),
	onTransitionSuccess: () => {},
	events: {
		request: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.amount } }),
					onResult: {
						machine: routedTarget,
						command: (context) => {
							// @ts-expect-error Routing builders cannot access storage.
							context.tx;
							return {
								id: 1,
								event: "confirm",
								actor: { id: "provider" },
								input: {
									receipt:
										context.outcome.status === "succeeded"
											? context.outcome.value
											: "failed",
								},
							};
						},
					},
				},
			],
		},
		skip: { from: ["pending"], to: "done" },
	},
});
void routedSource;

const routeStorage = {
	name: "invalid-route",
	key: "id" as const,
	state: "status" as const,
	states: ["pending", "done"] as const,
	lock: ({ tx: _tx, id }: { tx: Transaction; id: string }) => ({
		id,
		status: "pending",
		amount: 60,
	}),
	save: ({
		row,
		to,
	}: SaveContext<
		{ id: string; status: string; amount: number },
		Transaction,
		string,
		"pending" | "done"
	>) => ({ ...row, status: to }),
	onTransitionSuccess: () => {},
};
defineMachine({
	...routeStorage,
	events: {
		request: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.amount } }),
					onResult: {
						// @ts-expect-error The declaring machine has no unknown event.
						command: () => ({
							id: "request",
							event: "unknown",
							actor: { id: "provider" },
						}),
					},
				},
			],
		},
	},
});
defineMachine({
	...routeStorage,
	events: {
		request: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.amount } }),
					onResult: {
						machine: routedTarget,
						// @ts-expect-error Target commands require their own parsed input contract.
						command: () => ({ id: 1, event: "confirm", actor: { id: "provider" } }),
					},
				},
			],
		},
	},
});
const invalidRoutedIdentity = {
	id: "request",
	event: "confirm" as const,
	actor: { id: "provider" },
	input: { receipt: "paid" },
};
defineMachine({
	...routeStorage,
	events: {
		request: {
			from: ["pending"],
			to: "done",
			effects: [
				{
					effect: generatedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: row.amount } }),
					onResult: {
						machine: routedTarget,
						// @ts-expect-error Target identity is numeric, independent of source identity.
						command: () => invalidRoutedIdentity,
					},
				},
			],
		},
	},
});

async function publicEffectSendTypes(tx: Transaction) {
	const execution = await generatedEffect.send({ id: "payment:42", machine: declarativeGood });
	if (execution.status === "settled" && execution.outcome.status === "succeeded") {
		const receipt: string = execution.outcome.value;
		void receipt;
	}
	const direct = await generatedEffect.send({ id: "standalone", input: { amount: 60 } });
	if (direct.status === "succeeded") {
		const receipt: string = direct.value;
		void receipt;
	}
	// @ts-expect-error Select machine-backed recovery or direct invocation.
	generatedEffect.send({ id: "payment:42" });
	// @ts-expect-error The two invocation modes are mutually exclusive.
	generatedEffect.send({ id: "payment:42", machine: declarativeGood, input: { amount: 60 } });
	// @ts-expect-error Effect send takes no transaction context.
	generatedEffect.send({ id: "payment:42", machine: declarativeGood, tx });
	// @ts-expect-error Raw input retains its inferred type.
	generatedEffect.send({ id: "standalone", input: { amount: "60" } });
	// @ts-expect-error Query-only machines have no effect bindings.
	generatedEffect.send({ id: "payment:42", machine: readers });
}
void publicEffectSendTypes;

declare const parsedEffectStorage: EffectStorage<Transaction, { amount: number }, string>;
const parsedEffect = defineDurableEffect({
	name: "parsed-payment",
	...parsedEffectStorage,
	leaseMs: 100,
	maximumIdempotencyAgeMs: 1000,
	input: (input: { amount: string }) => ({ amount: Number(input.amount) }),
	handle: (context) => {
		const amount: number = context.input.amount;
		void amount;
		// @ts-expect-error Provider handlers never receive transaction contexts.
		context.tx;
		return { status: "succeeded", value: "receipt" };
	},
	reconcile: () => ({ status: "absent" }),
});
const parsedMachine = defineMachine({
	name: "parsed-machine",
	key: "id",
	state: "status",
	states: ["pending", "approved"],
	lock: database.lock,
	save: ({ row, to }) => ({ ...row, status: to }),
	onTransitionSuccess: (context) => {
		const names: readonly "parsed-payment"[] = context.effects;
		void names;
		// @ts-expect-error Success hooks do not expose tx.
		context.tx;
	},
	events: {
		skip: { from: ["pending"], to: "approved" },
		approve: {
			from: ["pending"],
			to: "approved",
			effects: [
				{
					effect: parsedEffect,
					input: ({ row }) => ({ id: row.id, snapshot: { amount: "60" } }),
					onResult: {
						command: ({ operation }) => {
							const amount: number = operation.snapshot.amount;
							void amount;
							return { id: operation.id, event: "skip", actor: { id: "provider" } };
						},
					},
				},
			],
		},
	},
});
void parsedMachine;

// @ts-expect-error Effect settlement storage must match the declaring machine.
effectWithWrongTx.send({ id: "payment:42", machine: declarativeGood });
