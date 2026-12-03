// Compile-only contracts for inferred inputs and lifecycle boundaries.

import type { EffectStorage } from "../src/effects.js";
import { defineDurableEffect } from "../src/effects.js";
import type {
	AuditContext,
	Context,
	QueryContext,
	SaveContext,
	StandardSchema,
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
	authorize: ({ input, row }) => {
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
	onTransitionSuccess: ({ input, row }) => {
		void input.count;
		void row.count;
	},
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			idempotency: {
				input: (input) => ({ count: input.count }),
				identify: ({ key, fingerprint, input }) => {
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
const queryAccess = ({ actor }: { actor: { id: string } }) => ({ owner: actor.id, limit: 1 });
const readers = defineMachine({
	name: "readers",
	queries: {
		list: {
			input: (value: { limit: string }) => Number(value.limit),
			authorize: queryAccess,
			read: ({ input, access }: QueryContext<number, ReturnType<typeof queryAccess>>) => [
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
declare const querySchema: StandardSchema<number, string>;
const schemaQuery = defineQuery({
	input: querySchema,
	validateInput: async (value) => Number(value),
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
// @ts-expect-error Parsed input does not replace the schema's raw input.
inferredQueries.query({ query: "schema", actor, input: 1 });
defineQuery({
	read: () => 1,
	// @ts-expect-error Query postconditions must remain synchronous.
	ensures: { invalid: async () => true },
});
defineQuery({
	input: (value: string) => value.length,
	// @ts-expect-error Parser overrides must produce the declared parsed type.
	validateInput: () => "wrong",
	read: ({ input }) => input,
});

// Standard Schema keeps distinct caller and validated input contracts.
declare const schema: StandardSchema<{ amount: number }, { amount: string }>;
const schemas = defineMachine({
	name: "schemas",
	key: "id",
	state: "status",
	states: ["pending", "done"],
	input: schema,
	lock: ({ id }: { id: string }) => ({ id, status: "pending", amount: 0 }),
	save: ({ row, input, to }) => ({ ...row, amount: input.amount, status: to }),
	events: { finish: { from: ["pending"], to: "done" } },
});
schemas.send({ id: "one", event: "finish", actor, input: { amount: "1" } });
// @ts-expect-error Standard Schema accepts its raw input only.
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
