// Compile-only contracts for inferred inputs and lifecycle boundaries.

import type { EffectStorage } from "../src/effects.js";
import { defineDurableEffect } from "../src/effects.js";
import type {
	AuditContext,
	Context,
	QueryAuthorizationContext,
	QueryContext,
	SaveContext,
} from "../src/index.js";
import { absent, defineMachine, defineQuery } from "../src/index.js";

type Row = { id: string; status: string; count: number; reviewer: string };
type Connection = { read(id: string): Row | undefined; write(row: Row): Row };
type Input = { connection: Connection; count: number };
declare const connection: Connection;
const actor = { id: "actor" };
const machine = defineMachine({
	name: "requests",
	key: "id",
	state: "status",
	states: ["pending", "approved", "rejected"],
	input: (value: { connection: Connection; count: string }) => ({
		connection: value.connection,
		count: Number(value.count),
	}),
	lock: ({ input, id }: { input: Input; id: string }) => input.connection.read(id),
	scope: ({ input }) => {
		const count: number = input.count;
		void count;
	},
	authorize: ({ input, row, event }) => {
		const name: "approve" | "reject" = event;
		void name;
		void input.connection;
		void row?.count;
	},
	save: ({ input, row, to, patch }) => input.connection.write({ ...row, ...patch, status: to }),
	observe: ({ input, id }) => ({ count: input.connection.read(id)?.count ?? 0 }),
	invariants: { valid: (facts) => facts.count >= 0 },
	audit: ({ input, entry }: AuditContext<Input, { id: string }>) => {
		const native: Connection = input.connection;
		const id: string = entry.id;
		void native;
		void id;
	},
	onTransitionSuccess: ({ input, row, event }) => {
		const name: "approve" | "reject" = event;
		void name;
		void input.count;
		void row.count;
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				input: (input) => ({ count: input.count }),
				identify: ({ key, fingerprint, input, event }) => {
					const name: "approve" = event;
					void name;
					const native: Connection = input.connection;
					void native;
					return { key, fingerprint, attempt: 1 };
				},
				handle: ({ previous }) => previous.row,
			},
			patch: ({ input, row }) => ({ count: row.count + input.count }),
			ensures: {
				increased: ({ input, before, after }) => after.count === before.count + input.count,
			},
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});
const command = {
	id: "one",
	event: "approve" as const,
	actor,
	input: { connection, count: "1" },
	idempotencyKey: "key",
};
async function machineContracts() {
	const row = await machine.send({
		...command,
		auditEntry: ({ row, input }) => {
			void input.count;
			return { id: row.id };
		},
	});
	const destination: "approved" = row.status;
	void destination;
	// @ts-expect-error Parsed input cannot replace raw input.
	machine.send({ ...command, input: { connection, count: 1 } });
	// @ts-expect-error Unknown event cannot widen the graph.
	machine.send({ ...command, event: "missing" });
	// @ts-expect-error Identity is inferred from lock.
	machine.send({ ...command, id: 1 });
	// @ts-expect-error Author input is required when its parser requires it.
	machine.send({ id: "one", event: "approve", actor, idempotencyKey: "key" });
	// @ts-expect-error Idempotent events require a key.
	machine.send({ id: "one", event: "approve", actor, input: command.input });
	// @ts-expect-error Unconfigured events cannot accept an idempotency key.
	machine.send({ ...command, event: "reject" });
	// @ts-expect-error Transaction is not a command field.
	machine.send({ ...command, tx: connection });
	// @ts-expect-error Audit hook determines payload shape.
	machine.send({ ...command, auditEntry: () => "invalid" });
}
void machineContracts;

// Storage handles are optional; plain business inputs retain inference.
const plain = defineMachine({
	name: "plain",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	input: (value: number) => value + 1,
	lock: ({ id }: { id: string }) => ({ id, status: "pending", count: 0 }),
	save: ({ row, input, to }) => ({ ...row, status: to, count: input }),
	events: { finish: { from: ["pending"], to: "done" } },
});
plain.send({ id: "one", event: "finish", actor, input: 2 });
// @ts-expect-error Primitive raw inputs remain typed.
plain.send({ id: "one", event: "finish", actor, input: "2" });
// @ts-expect-error Audit builders require an audit hook.
plain.send({ id: "one", event: "finish", actor, input: 2, auditEntry: () => "entry" });
const noInput = defineMachine({
	name: "absent",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
	save: ({ row, to, input }) => {
		const missing: undefined = input;
		void missing;
		return { ...row, status: to };
	},
	events: { finish: { from: ["pending"], to: "done" } },
});
noInput.send({ id: "one", event: "finish", actor });
// @ts-expect-error Machines without an input definition have no input contract.
noInput.send({ id: "one", event: "finish", actor, input: connection });
// @ts-expect-error No standalone transaction field is accepted.
noInput.send({ id: "one", event: "finish", actor, tx: connection });

// Explicit contexts remain available and extendable.
interface Extended extends Context<Row, number, string, "pending" | "done"> {
	readonly custom: boolean;
}
declare const extended: Extended;
const count: number = extended.input;
void count;
const writer = (context: SaveContext<Row, string, "pending" | "done", number>) => ({
	...context.row,
	status: context.to,
});
void writer;

const checked = defineMachine({
	name: "checked",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	lock: ({ id }: { id: string }) => ({ id, status: "pending", count: 0 }),
	save: ({ row, to }) => ({ ...row, status: to }),
	observe: () => ({ total: 0 }),
	events: {
		finish: {
			from: ["pending"],
			to: "done",
			patch: ({ row }) => {
				// @ts-expect-error Borrowed row is readonly.
				row.count = 1;
				return { count: 1 };
			},
			ensures: {
				valid: ({ before, after, row }) => {
					const total: number = before.total + after.total + row.count;
					void total;
					// @ts-expect-error Observations retain their inferred shape.
					void before.missing;
					return true;
				},
			},
		},
	},
});
void checked;
const protectedPatch = {
	name: "protected",
	key: "id" as const,
	state: "status" as const,
	states: ["pending", "done"] as const,
	lock: ({ id }: { id: string }) => ({ id, status: "pending", count: 0 }),
	save: ({ row, to }: { row: { id: string; status: string; count: number }; to: string }) => ({
		...row,
		status: to,
	}),
	events: {
		finish: { from: ["pending"] as const, to: "done" as const, patch: () => ({ id: "other" }) },
	},
};
// @ts-expect-error Patch builders cannot change identity.
defineMachine(protectedPatch);
const creation = defineMachine({
	name: "creation",
	key: "id",
	state: "status",
	states: ["pending"],
	input: (value: { amount: number }) => value,
	lock: ({ id: _id }: { id: string }) =>
		undefined as { id: string; status: string; amount: number } | undefined,
	create: ({ id, input, row, from, to }) => {
		const missing: undefined = row;
		const origin: null = from;
		void missing;
		void origin;
		return { id, status: to, amount: input.amount };
	},
	save: ({ row }) => row,
	events: { open: { from: [null], to: "pending" } },
});
creation.send({ id: "one", event: "open", actor, input: { amount: 1 } });

// Query producers independently infer raw input, output, access, and results.
const readers = defineMachine({
	name: "readers",
	queries: {
		list: {
			input: (value: { limit: string }) => Number(value.limit),
			authorize: ({ actor }: QueryAuthorizationContext<number>) => ({
				owner: actor.id,
				limit: 1,
			}),
			read: ({ input, access }: QueryContext<number, { owner: string; limit: number }>) => [
				{ id: access.owner, limit: input },
			],
			ensures: {
				bounded: ({ result, input, access }) => {
					const limit: number = input + access.limit;
					void limit;
					// @ts-expect-error Result arrays are readonly in checks.
					result.push({ id: "other", limit: 1 });
					return result.length <= input;
				},
			},
		},
		find: {
			input: (value: string) => ({ id: value }),
			read: ({ input }: QueryContext<{ id: string }>) => input.id,
		},
		public: {
			read: ({ input, access }: QueryContext) => {
				const empty: undefined = input;
				const none: undefined = access;
				void empty;
				void none;
				return true;
			},
		},
	},
});
async function queryContracts() {
	const rows: { id: string; limit: number }[] = await readers.query({
		query: "list",
		actor,
		input: { limit: "10" },
	});
	void rows;
	const id: string = await readers.query({ query: "find", actor, input: "one" });
	void id;
	const value: boolean = await readers.query({ query: "public", actor });
	void value;
	// @ts-expect-error Queries preserve independent input types.
	readers.query({ query: "find", actor, input: { limit: "10" } });
	// @ts-expect-error Parsed values cannot replace raw values.
	readers.query({ query: "list", actor, input: 10 });
	// @ts-expect-error Unknown queries are rejected.
	readers.query({ query: "missing", actor });
	// @ts-expect-error Query-only machines have no send method.
	readers.send({ id: "one", event: "finish", actor });
	// @ts-expect-error Transactions are not query command fields.
	readers.query({ query: "public", actor, tx: connection });
}
void queryContracts;

// A query boundary infers each stage before entering the machine's map.
const findQuery = defineQuery({
	input: (value: { id: string }) => value.id,
	authorize: async ({ input, actor, query }) => ({ id: input, owner: actor.id, name: query }),
	read: async ({ input, actor, access, query }) => {
		const id: string = input;
		const owner: string = actor.id;
		const name: string = query;
		// @ts-expect-error Authorization output has no invented field.
		void access.missing;
		return { id, owner, name, authorizedId: access.id };
	},
	ensures: {
		identified: ({ input, actor, access, query, result }) => {
			// @ts-expect-error Postcondition results remain readonly.
			result.id = "other";
			return result.id === input && result.owner === actor.id && access.name === query;
		},
	},
});
const publicQuery = defineQuery({
	read: ({ input, access, actor, query }) => {
		const empty: undefined = input;
		const none: undefined = access;
		void empty;
		void none;
		return actor.id.length + query.length;
	},
	ensures: { nonnegative: ({ result }) => result >= 0 },
});
const voidAuthorization = defineQuery({
	authorize: ({ input, actor }) => {
		const empty: undefined = input;
		void empty;
		void actor.id;
	},
	read: ({ access }) => {
		const none: undefined = access;
		return none;
	},
});
const queryInput = (value: string) => Number(value);
const schemaQuery = defineQuery({
	input: queryInput,
	read: ({ input, access }) => {
		const none: undefined = access;
		void none;
		return input.toFixed();
	},
});
const inferredQueries = defineMachine({
	name: "inferred-queries",
	queries: {
		find: findQuery,
		public: publicQuery,
		void: voidAuthorization,
		schema: schemaQuery,
		inline: { read: () => true },
	},
});
const inferredFind: Promise<{ id: string; owner: string; name: string; authorizedId: string }> =
	inferredQueries.query({ query: "find", actor, input: { id: "one" } });
const inferredPublic: Promise<number> = inferredQueries.query({ query: "public", actor });
const inferredVoid: Promise<undefined> = inferredQueries.query({ query: "void", actor });
const inferredSchema: Promise<string> = inferredQueries.query({
	query: "schema",
	actor,
	input: "1",
});
const inferredInline: Promise<boolean> = inferredQueries.query({ query: "inline", actor });
void [inferredFind, inferredPublic, inferredVoid, inferredSchema, inferredInline];
const combinedQueries = defineMachine({
	name: "combined-queries",
	key: "id",
	state: "status",
	states: ["pending"],
	lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
	save: ({ row }) => row,
	events: { refresh: { from: ["pending"], to: "pending" } },
	queries: {
		find: defineQuery({
			input: (value: { id: string }) => value.id,
			authorize: ({ input, actor }) => ({ id: input, owner: actor.id }),
			read: ({ input, access }) => input + access.owner,
			ensures: { identified: ({ result }) => result.length > 0 },
		}),
		public: publicQuery,
	},
});
const combinedResult: Promise<string> = combinedQueries.query({
	query: "find",
	actor,
	input: { id: "one" },
});
void combinedResult;
// @ts-expect-error The helper preserves required raw input.
inferredQueries.query({ query: "find", actor });
// @ts-expect-error Parsed input does not replace the callback's raw input.
inferredQueries.query({ query: "schema", actor, input: 1 });
defineQuery({
	read: () => 1,
	// @ts-expect-error Query postconditions must remain synchronous.
	ensures: { invalid: async () => true },
});
defineQuery({
	// @ts-expect-error Input accepts callbacks only.
	input: { parse: (value: string) => value.length },
	read: ({ input }) => input,
});

// Input callbacks preserve distinct caller and validated input types.
const parseAmount = (value: { amount: string }) => ({ amount: Number(value.amount) });
const schemas = defineMachine({
	name: "schemas",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	input: parseAmount,
	lock: ({ id }: { id: string }) => ({ id, status: "pending", amount: 0 }),
	save: ({ row, input, to }) => ({ ...row, amount: input.amount, status: to }),
	events: { finish: { from: ["pending"], to: "done" } },
});
schemas.send({ id: "one", event: "finish", actor, input: { amount: "1" } });
// @ts-expect-error The input callback accepts its raw input only.
schemas.send({ id: "one", event: "finish", actor, input: { amount: 1 } });

// Durable effect storage and provider inputs have independent contracts.
declare const storage: EffectStorage<Input, { orderId: string; count: number }, string>;
const effect = defineDurableEffect({
	name: "charge",
	load: storage.load,
	create: storage.create,
	save: storage.save,
	leaseMs: 100,
	maximumIdempotencyAgeMs: 1000,
	input: (input: { orderId: string; count: number }) => input,
	handle: ({ input, idempotencyKey }) => {
		const count: number = input.count;
		const key: string = idempotencyKey;
		void count;
		void key;
		return { status: "succeeded", value: "receipt" };
	},
	reconcile: () => ({ status: "absent" }),
});
const orders = defineMachine({
	name: "orders",
	key: "id",
	state: "status",
	states: ["pending", "requested", "done"],
	input: (input: Input) => input,
	lock: ({ input, id }: { input: Input; id: string }) => input.connection.read(id),
	save: ({ input, row, to }) => input.connection.write({ ...row, status: to }),
	onTransitionSuccess: ({ effects, input }) => {
		const names: readonly "charge"[] = effects;
		void names;
		void input.count;
	},
	events: {
		request: {
			from: ["pending"],
			to: "requested",
			effects: [
				{
					effect,
					input: ({ row }) => ({
						id: row.id,
						snapshot: { orderId: row.id, count: row.count },
					}),
					onResult: {
						command: ({ input, operation, outcome }) => {
							const receipt: string | undefined =
								outcome.status === "succeeded" ? outcome.value : undefined;
							void receipt;
							return {
								id: operation.snapshot.orderId,
								event: "finish",
								actor,
								input,
							};
						},
					},
				},
			],
		},
		finish: { from: ["requested"], to: "done" },
	},
});
effect.send({ id: "one", machine: orders });
effect.send({ id: "one", input: { orderId: "one", count: 1 } });
// @ts-expect-error Durable and direct invocation modes exclude each other.
effect.send({ id: "one", machine: orders, input: { orderId: "one", count: 1 } });
// @ts-expect-error Direct invocation requires validated provider input.
effect.send({ id: "one", input: { orderId: "one", count: "1" } });
// @ts-expect-error Effect sends do not accept a transaction.
effect.send({ id: "one", machine: orders, tx: connection });

// Result routing may target a machine with a completely different input.
const target = defineMachine({
	name: "target",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	input: (value: number) => String(value),
	lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
	save: ({ row, to, input }) => {
		const parsed: string = input;
		void parsed;
		return { ...row, status: to };
	},
	events: { finish: { from: ["pending"], to: "done" } },
});
const routed = defineMachine({
	name: "routed",
	key: "id",
	state: "status",
	states: ["pending", "requested"],
	input: (input: Input) => input,
	lock: ({ input, id }: { input: Input; id: string }) => input.connection.read(id),
	save: ({ row, to }) => ({ ...row, status: to }),
	onTransitionSuccess: () => {},
	events: {
		request: {
			from: ["pending"],
			to: "requested",
			effects: [
				{
					effect,
					input: ({ row }) => ({
						id: row.id,
						snapshot: { orderId: row.id, count: row.count },
					}),
					onResult: {
						machine: target,
						command: ({ operation }) => ({
							id: operation.snapshot.orderId,
							event: "finish",
							actor,
							input: 1,
						}),
					},
				},
			],
		},
	},
});
void routed;
const missingObserver = {
	name: "missing-observer",
	key: "id" as const,
	state: "status" as const,
	states: ["pending", "done"] as const,
	lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
	save: ({ row, to }: { row: { id: string; status: string }; to: string }) => ({
		...row,
		status: to,
	}),
	events: {
		finish: { from: ["pending"] as const, to: "done" as const, ensures: { valid: () => true } },
	},
};
// @ts-expect-error Declared checks require an observer.
defineMachine(missingObserver);
const missingCreator = {
	name: "missing-creator",
	key: "id" as const,
	state: "status" as const,
	states: ["pending"] as const,
	lock: ({ id: _id }: { id: string }) => undefined as { id: string; status: string } | undefined,
	save: ({ row }: { row: { id: string; status: string } }) => row,
	events: { open: { from: [null] as const, to: "pending" as const } },
};
// @ts-expect-error Creation events require a creator.
defineMachine(missingCreator);

// Consumers cannot add facts that their producers never supplied.
const inventedFacts = {
	name: "invented",
	key: "id" as const,
	state: "status" as const,
	states: ["pending", "done"] as const,
	lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
	save: ({ row, to }: { row: { id: string; status: string }; to: string }) => ({
		...row,
		status: to,
	}),
	observe: () => ({ count: 1 }),
	invariants: { valid: (facts: { count: number; secret: boolean }) => facts.secret },
	events: { finish: { from: ["pending"] as const, to: "done" as const } },
};
// @ts-expect-error Invariants cannot widen observed facts.
defineMachine(inventedFacts);
const asyncChecks = {
	name: "async-checks",
	key: "id" as const,
	state: "status" as const,
	states: ["pending", "done"] as const,
	lock: ({ id }: { id: string }) => ({ id, status: "pending" }),
	save: ({ row, to }: { row: { id: string; status: string }; to: string }) => ({
		...row,
		status: to,
	}),
	observe: () => ({ count: 1 }),
	events: {
		finish: {
			from: ["pending"] as const,
			to: "done" as const,
			ensures: { valid: async () => true },
		},
	},
};
// @ts-expect-error Postconditions are synchronous predicates.
defineMachine(asyncChecks);
const missingSuccess = {
	name: "missing-success",
	key: "id" as const,
	state: "status" as const,
	states: ["pending", "done"] as const,
	input: (input: Input) => input,
	lock: ({ input, id }: { input: Input; id: string }) => input.connection.read(id),
	save: ({ row, to }: { row: Row; to: string }) => ({ ...row, status: to }),
	events: {
		finish: {
			from: ["pending"] as const,
			to: "done" as const,
			effects: [
				{
					effect,
					input: ({ row }: { row: Row }) => ({
						id: row.id,
						snapshot: { orderId: row.id, count: row.count },
					}),
				},
			],
		},
	},
};
// @ts-expect-error Declared effects still require success notification.
defineMachine(missingSuccess);
// @ts-expect-error Query-only machines cannot recover prepared effects.
effect.send({ id: "one", machine: readers });
// @ts-expect-error Effects have no public preparation method.
effect.prepare({ id: "one", input: { orderId: "one", count: 1 } });
// @ts-expect-error Effects have no public run method.
effect.run("one");

// State types and event destinations retain their author-defined shape.
enum NumericState {
	Pending = 50,
	Approved = 10,
}
const numericStates = defineMachine({
	name: "numeric-states",
	key: "id",
	state: "status",
	states: [NumericState.Pending, NumericState.Approved],
	lock: ({ id }: { id: string }) => ({ id, status: NumericState.Pending as NumericState }),
	save: ({ row, to }) => ({ ...row, status: to }),
	events: { approve: { from: [NumericState.Pending], to: NumericState.Approved } },
});
async function numericStateTypes() {
	const row = await numericStates.send({ id: "one", event: "approve", actor });
	const approved: NumericState.Approved = row.status;
	void approved;
	// @ts-expect-error State membership remains typed.
	numericStates.graph.next("pending", "approve");
}
void numericStateTypes;
type ObjectState = { phase: "pending" } | { phase: "done"; result: true };
const objectStates = defineMachine({
	name: "object-states",
	key: "id",
	state: "status",
	states: [{ phase: "pending" }, { phase: "done", result: true }],
	lock: ({ id }: { id: string }) => ({ id, status: { phase: "pending" } as ObjectState }),
	save: ({ row, to }) => ({ ...row, status: { ...to } }),
	events: { finish: { from: [{ phase: "pending" }], to: { phase: "done", result: true } } },
});
async function objectStateTypes() {
	const row = await objectStates.send({ id: "one", event: "finish", actor });
	const phase: "done" = row.status.phase;
	const result: true = row.status.result;
	void phase;
	void result;
	// @ts-expect-error Undeclared object states are rejected.
	objectStates.graph.next({ phase: "missing" }, "finish");
}
void objectStateTypes;
const nullStates = defineMachine({
	name: "null-states",
	key: "id",
	state: "status",
	states: [null, undefined, true],
	lock: ({ id }: { id: string }) => ({ id, status: null as null | undefined | boolean }),
	save: ({ row, to }) => ({ ...row, status: to }),
	events: {
		finish: {
			from: [null],
			to: undefined,
			guard: ({ row, from }) => {
				const id: string = row.id;
				const source: null = from;
				void id;
				void source;
			},
		},
	},
});
void nullStates;

const explicitCreationState = defineMachine({
	name: "explicit-creation-state",
	key: "id",
	state: "status",
	states: [null, true],
	lock: ({ id: _id }: { id: string }) =>
		undefined as { id: string; status: null | boolean } | undefined,
	create: ({ id, to, from, row }) => {
		const source: typeof absent = from;
		const missing: undefined = row;
		void source;
		void missing;
		return { id, status: to };
	},
	save: ({ row }) => row,
	events: { open: { from: [absent], to: null } },
});
void explicitCreationState;

// Ordinary definitions retain inference without extracting their callbacks.
async function inlineInferenceContracts() {
	type StoredRow = { id: string; status: "pending" | "requested" | "done"; count: number };
	const rows = new Map<string, StoredRow>();
	const queries = defineMachine({
		name: "inline-queries",
		queries: {
			find: {
				input: async (raw: { id: string }) => raw.id,
				authorize: async ({ input, actor, query }) => {
					const name: "find" = query;
					void name;
					const row = rows.get(input);
					if (!row || !actor.id) throw new Error("Forbidden");
					return row;
				},
				read: async ({ input, access, query }) => {
					const name: "find" = query;
					void name;
					// @ts-expect-error Access retains its producer's fields.
					void access.missing;
					return { id: input, count: access.count };
				},
				ensures: {
					valid: ({ input, access, result, query }) => {
						const name: "find" = query;
						void name;
						// @ts-expect-error Query results remain readonly.
						result.count = 2;
						// @ts-expect-error Query result fields cannot be invented.
						void result.missing;
						return result.id === input && result.count === access.count;
					},
				},
			},
		},
	});
	const found: { id: string; count: number } = await queries.query({
		query: "find",
		actor,
		input: { id: "one" },
	});
	void found;
	// @ts-expect-error Queries require raw callback input.
	queries.query({ query: "find", actor, input: "one" });
	// @ts-expect-error Required callback input cannot be omitted.
	queries.query({ query: "find", actor });

	const multiple = defineMachine({
		name: "inline-query-boundaries",
		queries: {
			find: {
				input: (raw: { id: string }) => raw.id,
				authorize: ({ input, actor }: QueryAuthorizationContext<string>) => {
					const row = rows.get(input);
					if (!row || !actor.id) throw new Error("Forbidden");
					return row;
				},
				read: ({ input, access }: QueryContext<string, StoredRow>) => ({
					id: input,
					count: access.count,
				}),
				ensures: {
					valid: ({ input, access, result, query }) => {
						const name: "find" = query;
						void name;
						// @ts-expect-error Other query results cannot leak into find.
						void result.owner;
						return result.id === input && result.count === access.count;
					},
				},
			},
			count: {
				input: (raw: string) => Number(raw),
				authorize: ({ input, actor }: QueryAuthorizationContext<number>) => ({
					count: input,
					owner: actor.id,
				}),
				read: ({
					input,
					access,
				}: QueryContext<number, { count: number; owner: string }>) => ({
					total: input + access.count,
					owner: access.owner,
				}),
				ensures: {
					valid: ({ input, access, result }) => {
						// @ts-expect-error Each query keeps its own result fields.
						void result.id;
						return result.total === input + access.count;
					},
				},
			},
			public: { read: () => true },
		},
	});
	const multipleFind: { id: string; count: number } = await multiple.query({
		query: "find",
		actor,
		input: { id: "one" },
	});
	const multipleCount: { total: number; owner: string } = await multiple.query({
		query: "count",
		actor,
		input: "1",
	});
	const multiplePublic: boolean = await multiple.query({ query: "public", actor });
	void [multipleFind, multipleCount, multiplePublic];
	// @ts-expect-error Query input types remain independent.
	multiple.query({ query: "count", actor, input: { id: "one" } });

	const empty = defineMachine({ name: "empty-queries", queries: {} });
	// @ts-expect-error Empty definitions cannot invent query names.
	empty.query({ query: "missing", actor });

	const opaque = defineMachine({
		name: "opaque-result",
		queries: { raw: { read: (): unknown => ({ raw: true }) } },
	});
	const opaqueResult = await opaque.query({ query: "raw", actor });
	// @ts-expect-error Declared unknown results still require narrowing.
	void opaqueResult.raw;
	const queryMap: Record<string, { read: () => number }> = { count: { read: () => 1 } };
	const dynamic = defineMachine({ name: "known-dynamic-results", queries: queryMap });
	const dynamicResult: number = await dynamic.query({ query: "count", actor });
	void dynamicResult;

	const separate = defineMachine({
		name: "independent-query-inputs",
		queries: {
			count: { input: (raw: string) => raw.length, read: ({ input }) => input },
			public: { read: () => 1 },
		},
	});
	const publicResult: number = await separate.query({ query: "public", actor });
	const countResult: number = await separate.query({ query: "count", actor, input: "one" });
	void [publicResult, countResult];
	// @ts-expect-error One query's input cannot become another's input.
	separate.query({ query: "public", actor, input: "one" });

	const transitions = defineMachine({
		name: "inline-transitions",
		key: "id",
		state: "status",
		states: ["pending", "requested", "done"],
		input: (raw: string) => Number(raw),
		lock: ({ input }) => rows.get(String(input)),
		save: ({ row, to }) => ({ ...row, status: to }),
		events: {
			request: {
				from: ["pending"],
				to: "requested",
				guard: ({ event, from, to, row, input }) => {
					const name: "request" = event;
					const source: "pending" = from;
					const destination: "requested" = to;
					const loaded: "pending" = row.status;
					const value: number = input;
					void [name, source, destination, loaded, value];
				},
			},
			finish: { from: ["requested"], to: "done" },
		},
	});
	// @ts-expect-error Transition-only machines declare no query names.
	transitions.query({ query: "missing", actor });

	const requested = await transitions.send({ id: "one", event: "request", actor, input: "1" });
	const destination: "requested" = requested.status;
	void destination;
	// @ts-expect-error Identity comes from the loaded row's key.
	transitions.send({ id: 1, event: "request", actor, input: "1" });

	const creation = defineMachine({
		name: "inferred-creation",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		input: (raw: { count: number }) => raw,
		lock: ({ id: _id }: { id: string }) => undefined,
		create: ({ id, to, input }) => ({
			id,
			status: to,
			count: input.count,
		}),
		save: ({ row, to }) => ({ ...row, status: to }),
		observe: () => ({ valid: true }),
		onTransitionSuccess: ({ row }) => {
			const count: number = row.count;
			void count;
		},
		events: {
			open: {
				from: [absent],
				to: "pending",
				ensures: { counted: ({ row }) => row.count >= 0 },
			},
			finish: { from: ["pending"], to: "done" },
		},
	});
	const created = await creation.send({ id: "one", event: "open", actor, input: { count: 1 } });
	const finishedCreation = await creation.send({
		id: "one",
		event: "finish",
		actor,
		input: { count: 1 },
	});
	const finishedCount: number = finishedCreation.count;
	const finishedStatus: "done" = finishedCreation.status;
	void [finishedCount, finishedStatus];

	const count: number = created.count;
	const id: string = created.id;
	void [count, id];

	const fresh = defineMachine({
		name: "creation-without-a-loaded-row",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id: _id }: { id: string }) => undefined,
		create: ({ id, to }) => ({ id, status: to, count: 1 }),
		save: ({ row, to }) => ({ ...row, status: to }),
		events: {
			open: { from: [absent], to: "pending" },
			finish: { from: ["pending"], to: "done" },
		},
	});
	const freshRow = await fresh.send({ id: "one", event: "open", actor });
	const freshCount: number = freshRow.count;
	const freshId: string = freshRow.id;
	const later = await fresh.send({ id: "one", event: "finish", actor });
	const laterCount: number = later.count;
	const laterStatus: "done" = later.status;
	void [freshCount, freshId, laterCount, laterStatus];

	type Variant =
		| { id: string; status: "pending"; amount: number }
		| { id: string; status: "done"; receipt: string };
	const variants = new Map<string, Variant>();
	const lifecycle = defineMachine({
		name: "union-rows",
		key: "id",
		state: "status",
		states: ["pending", "done"],
		lock: ({ id }: { id: string }) => variants.get(id),
		save: ({ row, to }) =>
			to === "done"
				? { id: row.id, status: to, receipt: "receipt" }
				: { id: row.id, status: to, amount: 1 },
		observe: () => ({ valid: true }),
		events: {
			finish: {
				from: ["pending"],
				to: "done",
				guard: ({ row }) => {
					const amount: number = row.amount;
					void amount;
					// @ts-expect-error Pending rows have no receipt.
					void row.receipt;
				},
				patch: () => ({ receipt: "receipt" }),
				ensures: { valid: ({ row }) => row.receipt.length > 0 },
			},
		},
	});
	const completed = await lifecycle.send({ id: "one", event: "finish", actor });
	const receipt: string = completed.receipt;
	void receipt;
	// @ts-expect-error Completed rows have no pending-only fields.
	void completed.amount;

	const inferredEffect = defineDurableEffect({
		name: "inferred-provider",
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		load: ({ id: _id }: { id: string; input?: undefined }) => undefined,
		create: ({ row }) => row,
		save: ({ row }) => row,
		input: (raw: { id: string }) => ({ id: raw.id }),
		handle: ({ input }) => ({ status: "succeeded", value: input.id }),
		reconcile: () => ({ status: "absent" }),
	});
	const outcome = await inferredEffect.send({ id: "one", input: { id: "one" } });
	if (outcome.status === "succeeded") {
		const value: string = outcome.value;
		void value;
		// @ts-expect-error Provider results cannot widen to any.
		outcome.value.missing;
	}
	const reconciliation = defineDurableEffect({
		name: "inferred-reconciliation",
		leaseMs: 100,
		maximumIdempotencyAgeMs: 1000,
		load: ({ id: _id }: { id: string; input?: undefined }) => undefined,
		create: ({ row }) => row,
		save: ({ row }) => row,
		input: (raw: { id: string }) => raw,
		handle: () => ({ status: "failed", reason: "Declined" }),
		reconcile: ({ snapshot }) => ({ status: "succeeded", value: snapshot.id }),
	});
	const recovered = await reconciliation.send({ id: "one", input: { id: "one" } });
	if (recovered.status === "succeeded") {
		const value: string = recovered.value;
		void value;
		// @ts-expect-error Reconciled results retain their inferred type.
		recovered.value.missing;
	}

	// @ts-expect-error Input definitions accept callbacks only.
	defineQuery({ input: { parse: (raw: string) => raw }, read: () => true });
	// @ts-expect-error Partial generic lists cannot preserve inferred contracts.
	defineMachine<string, Row>({});
}
void inlineInferenceContracts;
