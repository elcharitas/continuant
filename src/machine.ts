import { ContinuantError, InvariantError, QueryInvariantError } from "./errors.js";
import { fingerprint } from "./fingerprint.js";
export type Awaitable<T> = T | PromiseLike<T>;
export type Actor = Readonly<{ id: string; type?: string }>;
// Validation uses a structural protocol with no schema dependency.
export type StandardSchema<T = unknown, Input = unknown> = {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly types?: { readonly input: Input; readonly output: T };
		readonly validate: (
			value: unknown,
		) => Awaitable<
			| { readonly value: T; readonly issues?: undefined }
			| { readonly issues: readonly unknown[] }
		>;
	};
};
// Parsed output may differ from the raw command input.
export type OutputOf<T> = T extends undefined
	? undefined
	: T extends StandardSchema<infer Output>
		? Output
		: T extends { readonly parse: (...args: never[]) => infer Output }
			? Awaited<Output>
			: T extends { readonly static: infer Output }
				? Output
				: T extends (...args: never[]) => infer Output
					? Awaited<Output>
					: unknown;
export type InputOf<T> = T extends undefined
	? undefined
	: T extends StandardSchema<unknown, infer Input>
		? Input
		: T extends { readonly parse: (input: infer Input) => unknown }
			? Input
			: T extends { readonly static: infer Input }
				? Input
				: T extends (input: infer Input) => unknown
					? Input
					: unknown;
// Protected keys stay forbidden even on otherwise partial patches.
export type Patch<Row, Protected extends keyof Row = never> = Readonly<
	Partial<Omit<Row, Protected>> & { [Key in Protected]?: never }
>;

export type IdempotencyIdentity = Readonly<{ key: string; fingerprint: string }>;
export type IdempotencyContext = IdempotencyIdentity &
	Readonly<{ attempt: number; isRetry: boolean }>;
export type PreviousExecution<Row> = Readonly<{ row: Readonly<Row> }>;
export type IdentifiedExecution<Row> = IdempotencyIdentity &
	Readonly<{ attempt: number; previous?: PreviousExecution<Row> }>;
export type IdentifyContext<Input, Tx, Id> = IdempotencyIdentity &
	Readonly<{ tx: Tx; id: Id; machine: string; event: string; input: Input; actor: Actor }>;
export type Idempotency<Row, Input, Tx, Id> = {
	readonly identify: (
		context: IdentifyContext<Input, Tx, Id>,
	) => Awaitable<IdentifiedExecution<Row>>;
	readonly handle?: (
		context: IdentifyContext<Input, Tx, Id> & {
			readonly attempt: number;
			readonly isRetry: boolean;
			readonly previous: PreviousExecution<Row>;
		},
	) => Awaitable<Readonly<Row>>;
};

export type SaveContext<Row, Tx, Id, State extends string> = {
	readonly tx: Tx;
	readonly id: Id;
	readonly row: Readonly<Row>;
	readonly from: State;
	readonly to: State;
	readonly patch: Patch<Row> | undefined;
	readonly idempotency?: IdempotencyContext;
};

// Each execution borrows its row, input, actor, and transaction.
export interface Context<
	Row,
	Input,
	Tx,
	Id,
	State extends string,
	From extends State | null = State,
> {
	readonly tx: Tx;
	readonly id: Id;
	readonly row: Readonly<Row>;
	readonly input: Input;
	readonly actor: Actor;
	readonly event: string;
	readonly from: From;
	readonly to: State;
	readonly now: Date;
	readonly idempotency?: IdempotencyContext;
}

// Correlate an absent row with its null source for narrowing.
type PhaseContext<Row, Input, Tx, Id, State extends string, From extends State | null> = [
	From,
] extends [null]
	? Context<undefined, Input, Tx, Id, State, null>
	: null extends From
		?
				| Context<undefined, Input, Tx, Id, State, null>
				| Context<Row, Input, Tx, Id, State, Exclude<From, null>>
		: Context<Row, Input, Tx, Id, State, From>;

// The audit payload belongs to the application and stays unchanged.
export type AuditContext<Tx, Entry> = {
	readonly tx: Tx;
	readonly entry: Entry;
};

// Observers read persisted facts without relying on a returned row.
export type ObservationContext<Input, Tx, Id> = {
	readonly tx: Tx;
	readonly id: Id;
	readonly input: Input;
	readonly actor: Actor;
	readonly event: string;
	readonly now: Date;
};

export type CreateContext<Row, Input, Tx, Id, State extends string> = Context<
	undefined,
	Input,
	Tx,
	Id,
	State,
	null
> & {
	readonly patch: Patch<Row> | undefined;
};

// Checks consume the observed shape without widening it.
export type Invariant<Observation> = (observation: Readonly<NoInfer<Observation>>) => boolean;

// Omit transaction access from pure postcondition callbacks.
export type EnsuresContext<
	Row,
	Input,
	Tx,
	Id,
	State extends string,
	Observation,
	From extends State | null = State,
> = Omit<Context<Row, Input, Tx, Id, State, From>, "row" | "tx"> & {
	readonly row: Readonly<Row>;
	readonly before: Readonly<NoInfer<Observation>>;
	readonly after: Readonly<NoInfer<Observation>>;
};

export type Rule<
	Row,
	Input,
	Tx,
	Id,
	State extends string,
	Protected extends keyof Row = never,
	From extends State | null = State,
	To extends State = State,
	Observation = never,
	StateKey extends keyof Row = never,
> = {
	readonly from: readonly From[];
	readonly to: To;
	readonly idempotency?: Idempotency<
		Omit<Row, StateKey> & { [K in StateKey]: NoInfer<To> },
		Input,
		Tx,
		Id
	>;
	readonly authorize?: (
		context: PhaseContext<Row, Input, Tx, Id, State, From>,
	) => Awaitable<void>;
	readonly guard?: (context: PhaseContext<Row, Input, Tx, Id, State, From>) => Awaitable<void>;
	readonly patch?: (
		context: PhaseContext<Row, Input, Tx, Id, State, From>,
	) => Awaitable<Patch<Row, Protected>>;
	readonly writeRelated?: (
		context: Omit<Context<Row, Input, Tx, Id, State, From>, "row" | "to"> & {
			readonly row: Readonly<Omit<Row, StateKey> & { [K in StateKey]: To }>;
			readonly to: To;
		},
	) => Awaitable<void>;
	readonly ensures?: Readonly<
		Record<
			string,
			(
				context: EnsuresContext<
					Omit<Row, StateKey> & { [K in StateKey]: To },
					Input,
					Tx,
					Id,
					State,
					Observation,
					From
				> & { readonly to: To },
			) => boolean
		>
	>;
};

export type Command<Event extends string, Input, Id, AuditEntryContext = never, Entry = never> = {
	readonly id: Id;
	readonly event: Event;
	readonly actor: Actor;
	readonly idempotencyKey?: string;
	// With no typed hook, Entry defaults to never and disables auditing.
	readonly auditEntry?: [Entry] extends [never]
		? never
		: (context: AuditEntryContext) => Awaitable<Entry>;
} & (undefined extends Input ? { readonly input?: Input } : { readonly input: Input });

// Query context types are independent of stored entity states.
export type QueryAuthorizationContext<Tx, Input> = {
	readonly tx: Tx;
	readonly input: Input;
	readonly actor: Actor;
	readonly query: string;
};

export type QueryContext<Tx, Input = undefined, Access = undefined> = QueryAuthorizationContext<
	Tx,
	Input
> & { readonly access: Access };

export type QueryEnsuresContext<Input, Access, Result> = {
	readonly input: Input;
	readonly actor: Actor;
	readonly query: string;
	readonly access: Access;
	readonly result: Readonly<Result>;
};

export type QueryCommand<Name extends string, Input = undefined> = {
	readonly query: Name;
	readonly actor: Actor;
} & (undefined extends Input ? { readonly input?: Input } : { readonly input: Input });

type QueryOutput<Schema> = unknown extends Schema ? undefined : OutputOf<Schema>;
type QueryInput<Schema> = unknown extends Schema ? undefined : InputOf<Schema>;
type QueryFunction = (...args: never[]) => unknown;
type QueryAccess<F> = QueryFunction extends F
	? undefined
	: F extends QueryFunction
		? Awaited<ReturnType<F>> extends void
			? undefined
			: Awaited<ReturnType<F>>
		: undefined;
type AuthorizerTx<F> = F extends (context: infer C) => unknown
	? C extends { readonly tx: infer Tx }
		? Tx
		: unknown
	: unknown;
type QueryTx<Fallback, Authorizer, Reader> = unknown extends Fallback
	? unknown extends AuthorizerTx<Authorizer>
		? Reader
		: AuthorizerTx<Authorizer>
	: Fallback;
type QuerySlots = {
	readonly input?: unknown;
	readonly authorize?: unknown;
	readonly read?: unknown;
	readonly ensures?: unknown;
	readonly validateInput?: unknown;
};

// Producer maps keep each query's inferred values independent.
type QueryDefinitions<
	Tx,
	Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
> = { [K in keyof Schemas]: QuerySlots & { readonly input?: Schemas[K] } } & {
	[K in keyof Authorizers]: QuerySlots & {
		readonly authorize?: Authorizers[K] &
			((
				context: QueryAuthorizationContext<
					QueryTx<NoInfer<Tx>, NoInfer<Authorizers[K]>, NoInfer<Readers[K & string]>>,
					NoInfer<QueryOutput<Schemas[K & string]>>
				>,
			) => unknown);
	};
} & {
	[K in keyof Readers]: QuerySlots & {
		readonly read: (
			context: QueryContext<
				QueryTx<NoInfer<Tx>, NoInfer<Authorizers[K & string]>, Readers[K]>,
				NoInfer<QueryOutput<Schemas[K & string]>>,
				NoInfer<QueryAccess<Authorizers[K & string]>>
			>,
		) => unknown;
	};
} & {
	[K in keyof Results]: {
		readonly input?: unknown;
		readonly authorize?: unknown;
		readonly validateInput?: (
			input: unknown,
		) => Awaitable<NoInfer<QueryOutput<Schemas[K & string]>>>;
		readonly read: (
			context: QueryContext<
				QueryTx<
					NoInfer<Tx>,
					NoInfer<Authorizers[K & string]>,
					NoInfer<Readers[K & string]>
				>,
				NoInfer<QueryOutput<Schemas[K & string]>>,
				NoInfer<QueryAccess<Authorizers[K & string]>>
			>,
		) => Results[K];
		readonly ensures?: Readonly<
			Record<
				string,
				(
					context: NoInfer<
						QueryEnsuresContext<
							QueryOutput<Schemas[K & string]>,
							QueryAccess<Authorizers[K & string]>,
							Awaited<Results[K]>
						>
					>,
				) => boolean
			>
		>;
	};
};

type QueryMachine<
	Tx,
	Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
> = {
	readonly query: <K extends Extract<keyof Results, string>>(
		tx: QueryTx<Tx, Authorizers[K], Readers[K]>,
		command: QueryCommand<K, NoInfer<QueryInput<Schemas[K]>>>,
	) => Promise<Awaited<Results[K]>>;
};

type QueryOnly<
	Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
> = {
	readonly name: string;
	readonly queries: QueryDefinitions<unknown, Schemas, Authorizers, Readers, Results>;
	readonly events?: never;
	readonly key?: never;
	readonly state?: never;
	readonly states?: never;
	readonly lock?: never;
	readonly save?: never;
	readonly create?: never;
	readonly input?: never;
	readonly validateInput?: never;
	readonly scope?: never;
	readonly authorize?: never;
	readonly guard?: never;
	readonly observe?: never;
	readonly invariants?: never;
	readonly audit?: never;
	readonly clock?: never;
};

type Result<Row, Key extends keyof Row, State> = Readonly<Omit<Row, Key> & { [K in Key]: State }>;
type Sources<State extends string> = Record<string, readonly State[] | readonly [null]>;
type Destinations<State extends string> = Record<string, State>;

type PersistedContext<Row, Input, Tx, Id, State extends string, From extends State | null> = Omit<
	Context<Row, Input, Tx, Id, State, From>,
	"row"
> & { readonly row: Readonly<Row> };

type IdempotentEvents<Policies> = {
	[E in keyof Policies]: unknown extends Policies[E] ? never : E;
}[keyof Policies];
// Explicit generics can erase event policy inference.
type IdempotencyCommand<Event, Policies> = string extends keyof Policies
	? { readonly idempotencyKey?: string }
	: Event extends IdempotentEvents<Policies>
		? { readonly idempotencyKey: string }
		: { readonly idempotencyKey?: never };

// Infer transition literals before typing their callbacks.
type EventRule<
	Row,
	Input,
	Tx,
	Id,
	State extends string,
	Protected extends keyof Row,
	StateKey extends keyof Row,
	From extends readonly (State | null)[],
	To extends State,
	Observation,
	Observed extends boolean,
	Enabled extends boolean = false,
> = Omit<
	Rule<
		Row,
		Input,
		Tx,
		Id,
		State,
		Protected,
		NoInfer<From[number]>,
		NoInfer<To>,
		NoInfer<Observation>,
		StateKey
	>,
	"from" | "to" | "ensures" | "authorize" | "idempotency"
> & {
	readonly idempotency?: Enabled extends true
		? Idempotency<Omit<Row, StateKey> & { [K in StateKey]: NoInfer<To> }, Input, Tx, Id>
		: never;
	readonly authorize?: (
		context: PhaseContext<
			Row,
			Input,
			Tx,
			Id,
			State,
			Enabled extends true ? State | Extract<From[number], null> : From[number]
		>,
	) => Awaitable<void>;
	readonly from: From;
	readonly to: To;
	readonly ensures?: Observed extends true
		? Rule<
				Row,
				Input,
				Tx,
				Id,
				State,
				Protected,
				NoInfer<From[number]>,
				NoInfer<To>,
				NoInfer<Observation>,
				StateKey
			>["ensures"]
		: never;
};

type Definition<
	Tx,
	Id,
	Row extends object,
	Schema,
	Key extends keyof Row & string,
	StateKey extends keyof Row & string,
	State extends Extract<Row[StateKey], string>,
	From extends Sources<State>,
	To extends Destinations<State>,
	Entry,
	Observation,
	Observed extends boolean,
	Policies extends Record<string, unknown> = Record<never, never>,
	Enabled extends boolean = false,
> = {
	readonly name: string;
	readonly key: Key;
	readonly state: StateKey;
	readonly states: readonly State[];
	readonly lock: (tx: Tx, id: Id) => Awaitable<Row | undefined>;
	readonly save: (
		context: SaveContext<NoInfer<Row>, Tx, Id, State>,
	) => Awaitable<Readonly<NoInfer<Row>> | undefined>;
	readonly create?: (
		context: CreateContext<NoInfer<Row>, OutputOf<Schema>, Tx, Id, State>,
	) => Awaitable<Readonly<NoInfer<Row>> | undefined>;
	readonly input?: Schema;
	readonly validateInput?: (input: unknown) => Awaitable<OutputOf<Schema>>;
	readonly scope?: (context: {
		readonly tx: Tx;
		readonly id: Id;
		readonly input: OutputOf<Schema>;
		readonly actor: Actor;
	}) => Awaitable<void>;
	readonly authorize?: (
		context: PhaseContext<
			NoInfer<Row>,
			OutputOf<Schema>,
			Tx,
			Id,
			State,
			State | Extract<NoInfer<From[keyof From][number]>, null>
		>,
	) => Awaitable<void>;
	readonly guard?: (
		context: PhaseContext<
			NoInfer<Row>,
			OutputOf<Schema>,
			Tx,
			Id,
			State,
			State | Extract<NoInfer<From[keyof From][number]>, null>
		>,
	) => Awaitable<void>;
	readonly observe?: (
		context: ObservationContext<OutputOf<Schema>, Tx, Id>,
	) => Awaitable<Observation>;
	readonly invariants?: Observed extends true
		? Readonly<Record<string, Invariant<Observation>>>
		: never;
	readonly clock?: () => Date;
	readonly events: {
		[E in keyof From & keyof To]: EventRule<
			NoInfer<Row>,
			OutputOf<Schema>,
			Tx,
			Id,
			State,
			Key | StateKey,
			StateKey,
			From[E],
			To[E],
			Observation,
			Observed,
			Enabled
		>;
	} & {
		[E in keyof Policies]: Partial<
			Readonly<
				Record<
					"from" | "to" | "authorize" | "guard" | "patch" | "writeRelated" | "ensures",
					unknown
				>
			>
		> & { readonly idempotency?: Policies[E] };
	};
	readonly audit?: (context: AuditContext<Tx, Entry>) => Awaitable<unknown>;
};

// Only declared absence events make creation mandatory.
type CreationRequirement<Row, Input, Tx, Id, State extends string, From extends Sources<State>> =
	null extends NoInfer<From[keyof From][number]>
		? {
				readonly create: (
					context: CreateContext<NoInfer<Row>, Input, Tx, Id, State>,
				) => Awaitable<Readonly<NoInfer<Row>> | undefined>;
			}
		: unknown;

type Machine<
	Tx,
	Id,
	Row extends object,
	Schema,
	StateKey extends keyof Row,
	State extends string,
	From extends Sources<State>,
	To extends Destinations<State>,
	Entry,
	Policies extends Record<string, unknown> = Record<never, never>,
> = {
	readonly name: string;
	readonly graph: {
		readonly next: (
			state: State | Extract<From[keyof From][number], null>,
			event: Extract<keyof From & keyof To, string>,
		) => State | undefined;
	};
	readonly send: <E extends Extract<keyof From & keyof To, string>>(
		tx: Tx,
		command: Command<
			E,
			InputOf<Schema>,
			Id,
			PersistedContext<
				Result<Row, StateKey, To[E]>,
				OutputOf<Schema>,
				Tx,
				Id,
				State,
				From[E][number]
			> & { readonly event: E; readonly to: To[E] },
			NoInfer<Entry>
		> &
			IdempotencyCommand<NoInfer<E>, Policies>,
	) => Promise<Result<Row, StateKey, To[E]>>;
};

// Resolve parser protocols once, outside the send path.
function parser(schema: unknown, custom: ((value: unknown) => Awaitable<unknown>) | undefined) {
	if (custom) return custom;
	if (schema === undefined) return undefined;
	if (typeof schema === "function") return schema as (value: unknown) => Awaitable<unknown>;
	if (schema === null || typeof schema !== "object") {
		throw new ContinuantError("DEFINITION", "Input requires a parser or Standard Schema");
	}
	if ("~standard" in schema) {
		const standard = schema["~standard"] as {
			version: number;
			validate(value: unknown): Awaitable<{ value?: unknown; issues?: readonly unknown[] }>;
		};
		if (standard.version !== 1 || typeof standard.validate !== "function") {
			throw new ContinuantError("DEFINITION", "Unsupported Standard Schema");
		}
		return async (value: unknown) => {
			const result = await standard.validate(value);
			if (result.issues) throw new ContinuantError("INPUT", "Input validation failed");
			return result.value;
		};
	}
	if ("parse" in schema && typeof schema.parse === "function") {
		const parse = schema.parse as (value: unknown) => Awaitable<unknown>;
		// Some parser methods depend on their schema instance.
		return (value: unknown) => parse.call(schema, value);
	}
	throw new ContinuantError(
		"DEFINITION",
		"Supply validateInput for schemas without a runtime parser",
	);
}

// Query metadata is captured once, outside the execution path.
function compileQueries(name: string, definitions: unknown) {
	type Base = QueryAuthorizationContext<unknown, unknown>;
	type Read = QueryContext<unknown, unknown, unknown>;
	type Ensures = QueryEnsuresContext<unknown, unknown, unknown>;
	type Compiled = {
		parse: ((input: unknown) => Awaitable<unknown>) | undefined;
		authorize: ((context: Base) => unknown) | undefined;
		read: (context: Read) => unknown;
		checks: readonly (readonly [string, (context: Ensures) => boolean])[];
	};
	const queries = new Map<string, Compiled>();
	if (definitions !== undefined) {
		if (definitions === null || typeof definitions !== "object" || Array.isArray(definitions))
			throw new ContinuantError("DEFINITION", "queries must be an object");
		for (const [key, value] of Object.entries(definitions)) {
			if (!key || !value || typeof value !== "object" || Array.isArray(value))
				throw new ContinuantError("DEFINITION", "Queries require names and definitions");
			const definition = value as Record<string, unknown>;
			if (
				typeof definition.read !== "function" ||
				(definition.authorize !== undefined &&
					typeof definition.authorize !== "function") ||
				(definition.validateInput !== undefined &&
					typeof definition.validateInput !== "function")
			)
				throw new ContinuantError("DEFINITION", `Invalid query callbacks: ${key}`);
			const predicates = definition.ensures;
			if (
				predicates !== undefined &&
				(predicates === null || typeof predicates !== "object" || Array.isArray(predicates))
			)
				throw new ContinuantError("DEFINITION", `Invalid query checks: ${key}`);
			const checks: (readonly [string, (context: Ensures) => boolean])[] = [];
			if (predicates !== undefined)
				for (const [rule, predicate] of Object.entries(predicates)) {
					if (!rule || typeof predicate !== "function")
						throw new ContinuantError(
							"DEFINITION",
							`Invalid query check: ${key}.${rule}`,
						);
					checks.push(Object.freeze([rule, predicate as (context: Ensures) => boolean]));
				}
			queries.set(key, {
				parse: parser(definition.input, definition.validateInput as Compiled["parse"]),
				authorize: definition.authorize as Compiled["authorize"],
				read: definition.read as Compiled["read"],
				checks: Object.freeze(checks),
			});
		}
	}
	return async (tx: unknown, command: QueryCommand<string, unknown>): Promise<unknown> => {
		const query = queries.get(command.query);
		if (!query) throw new ContinuantError("STATE", "Unknown query");
		if (typeof command.actor?.id !== "string" || !command.actor.id)
			throw new ContinuantError("INPUT", "Actor identity is required");
		const input = query.parse ? await query.parse(command.input) : command.input;
		const context = {
			tx,
			input,
			actor: command.actor,
			query: command.query,
			access: undefined as unknown,
		};
		if (query.authorize) context.access = await query.authorize(context);
		const result = await query.read(context);
		if (query.checks.length > 0) {
			// Predicates share one context and never receive the transaction.
			const facts = {
				input,
				actor: command.actor,
				query: command.query,
				access: context.access,
				result,
			};
			// Direct tuple access avoids iterator overhead in query checks.
			for (let index = 0; index < query.checks.length; index++) {
				const entry = query.checks[index] as (typeof query.checks)[number];
				const rule = entry[0];
				const predicate = entry[1];
				let checked: unknown;
				try {
					checked = predicate(facts as Ensures);
				} catch (cause) {
					throw new QueryInvariantError(name, command.query, rule, cause);
				}
				if (checked !== true) {
					// Consume invalid async rejections without accepting them.
					if (
						checked !== null &&
						(typeof checked === "object" || typeof checked === "function")
					)
						void Promise.resolve(checked).catch(() => {});
					throw new QueryInvariantError(name, command.query, rule);
				}
			}
		}
		return result;
	};
}

// Query-only machines infer native transactions from their callbacks.
export function defineMachine<
	const Schemas extends Record<string, unknown>,
	Authorizers extends Record<string, unknown>,
	Readers extends Record<string, unknown>,
	Results extends Record<string, unknown>,
>(
	definition: QueryOnly<Schemas, Authorizers, Readers, Results>,
): Readonly<{ name: string }> & QueryMachine<unknown, Schemas, Authorizers, Readers, Results>;

// Infer the row and transaction from the lock callback.
// Observer results supply all invariant and postcondition types.
export function defineMachine<
	Tx,
	Id,
	Row extends object,
	Schema = undefined,
	const Key extends keyof Row & string = keyof Row & string,
	const StateKey extends keyof Row & string = keyof Row & string,
	const States extends readonly Extract<Row[StateKey], string>[] = readonly Extract<
		Row[StateKey],
		string
	>[],
	const From extends Sources<States[number]> = Sources<States[number]>,
	const To extends Destinations<States[number]> = Destinations<States[number]>,
	Entry = never,
	Observation = unknown,
	const Schemas extends Record<string, unknown> = Record<never, never>,
	Authorizers extends Record<string, unknown> = Record<never, never>,
	Readers extends Record<string, unknown> = Record<never, never>,
	Results extends Record<string, unknown> = Record<never, never>,
	const Policies extends Record<string, unknown> = Record<never, never>,
>(
	definition: Definition<
		Tx,
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true,
		Policies
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<NoInfer<Tx>, Schemas, Authorizers, Readers, Results>;
		readonly observe: (
			context: ObservationContext<OutputOf<Schema>, Tx, Id>,
		) => Awaitable<Observation>;
	} & CreationRequirement<Row, OutputOf<Schema>, Tx, Id, States[number], From>,
): Machine<Tx, Id, Row, Schema, StateKey, States[number], From, To, Entry, Policies> &
	QueryMachine<Tx, Schemas, Authorizers, Readers, Results>;
export function defineMachine<
	Tx,
	Id,
	Row extends object,
	Schema = undefined,
	const Key extends keyof Row & string = keyof Row & string,
	const StateKey extends keyof Row & string = keyof Row & string,
	const States extends readonly Extract<Row[StateKey], string>[] = readonly Extract<
		Row[StateKey],
		string
	>[],
	const From extends Sources<States[number]> = Sources<States[number]>,
	const To extends Destinations<States[number]> = Destinations<States[number]>,
	Entry = never,
	Observation = unknown,
	const Schemas extends Record<string, unknown> = Record<never, never>,
	Authorizers extends Record<string, unknown> = Record<never, never>,
	Readers extends Record<string, unknown> = Record<never, never>,
	Results extends Record<string, unknown> = Record<never, never>,
	const Policies extends Record<string, unknown> = Record<never, never>,
>(
	definition: Definition<
		Tx,
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		false,
		Policies
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<NoInfer<Tx>, Schemas, Authorizers, Readers, Results>;
		readonly observe?: never;
	} & CreationRequirement<Row, OutputOf<Schema>, Tx, Id, States[number], From>,
): Machine<Tx, Id, Row, Schema, StateKey, States[number], From, To, Entry, Policies> &
	QueryMachine<Tx, Schemas, Authorizers, Readers, Results>;
// Infer the row and transaction from the lock callback.
// Observer results supply all invariant and postcondition types.
export function defineMachine<
	Tx,
	Id,
	Row extends object,
	Schema = undefined,
	const Key extends keyof Row & string = keyof Row & string,
	const StateKey extends keyof Row & string = keyof Row & string,
	const States extends readonly Extract<Row[StateKey], string>[] = readonly Extract<
		Row[StateKey],
		string
	>[],
	const From extends Sources<States[number]> = Sources<States[number]>,
	const To extends Destinations<States[number]> = Destinations<States[number]>,
	Entry = never,
	Observation = unknown,
	const Schemas extends Record<string, unknown> = Record<never, never>,
	Authorizers extends Record<string, unknown> = Record<never, never>,
	Readers extends Record<string, unknown> = Record<never, never>,
	Results extends Record<string, unknown> = Record<never, never>,
	const Policies extends Record<string, unknown> = Record<string, unknown>,
>(
	definition: Definition<
		Tx,
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true,
		Policies,
		true
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<NoInfer<Tx>, Schemas, Authorizers, Readers, Results>;
		readonly observe: (
			context: ObservationContext<OutputOf<Schema>, Tx, Id>,
		) => Awaitable<Observation>;
	} & CreationRequirement<Row, OutputOf<Schema>, Tx, Id, States[number], From>,
): Machine<Tx, Id, Row, Schema, StateKey, States[number], From, To, Entry, Policies> &
	QueryMachine<Tx, Schemas, Authorizers, Readers, Results>;
export function defineMachine<
	Tx,
	Id,
	Row extends object,
	Schema = undefined,
	const Key extends keyof Row & string = keyof Row & string,
	const StateKey extends keyof Row & string = keyof Row & string,
	const States extends readonly Extract<Row[StateKey], string>[] = readonly Extract<
		Row[StateKey],
		string
	>[],
	const From extends Sources<States[number]> = Sources<States[number]>,
	const To extends Destinations<States[number]> = Destinations<States[number]>,
	Entry = never,
	Observation = unknown,
	const Schemas extends Record<string, unknown> = Record<never, never>,
	Authorizers extends Record<string, unknown> = Record<never, never>,
	Readers extends Record<string, unknown> = Record<never, never>,
	Results extends Record<string, unknown> = Record<never, never>,
	const Policies extends Record<string, unknown> = Record<string, unknown>,
>(
	definition: Definition<
		Tx,
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		false,
		Policies,
		true
	> & {
		readonly states: States;
		readonly queries?: QueryDefinitions<NoInfer<Tx>, Schemas, Authorizers, Readers, Results>;
		readonly observe?: never;
	} & CreationRequirement<Row, OutputOf<Schema>, Tx, Id, States[number], From>,
): Machine<Tx, Id, Row, Schema, StateKey, States[number], From, To, Entry, Policies> &
	QueryMachine<Tx, Schemas, Authorizers, Readers, Results>;
export function defineMachine<
	Tx,
	Id,
	Row extends object,
	Schema = undefined,
	const Key extends keyof Row & string = keyof Row & string,
	const StateKey extends keyof Row & string = keyof Row & string,
	const States extends readonly Extract<Row[StateKey], string>[] = readonly Extract<
		Row[StateKey],
		string
	>[],
	const From extends Sources<States[number]> = Sources<States[number]>,
	const To extends Destinations<States[number]> = Destinations<States[number]>,
	Entry = never,
	Observation = unknown,
	const Schemas extends Record<string, unknown> = Record<never, never>,
	Authorizers extends Record<string, unknown> = Record<never, never>,
	Readers extends Record<string, unknown> = Record<never, never>,
	Results extends Record<string, unknown> = Record<never, never>,
>(value: unknown): unknown {
	const configuration = value as
		| (Definition<
				Tx,
				Id,
				Row,
				Schema,
				Key,
				StateKey,
				States[number],
				From,
				To,
				Entry,
				Observation,
				true
		  > & {
				readonly states: States;
				readonly queries?: QueryDefinitions<
					NoInfer<Tx>,
					Schemas,
					Authorizers,
					Readers,
					Results
				>;
		  })
		| QueryOnly<Schemas, Authorizers, Readers, Results>;
	if (!configuration.name) throw new ContinuantError("DEFINITION", "Machine name is required");
	const query = compileQueries(configuration.name, configuration.queries);
	if (configuration.events === undefined) {
		if (
			configuration.queries === undefined ||
			[
				"key",
				"state",
				"states",
				"lock",
				"save",
				"create",
				"input",
				"validateInput",
				"scope",
				"authorize",
				"guard",
				"observe",
				"invariants",
				"audit",
				"clock",
			].some((key) => Object.hasOwn(configuration, key))
		)
			throw new ContinuantError(
				"DEFINITION",
				"Query-only machines cannot define lifecycle fields",
			);
		return Object.freeze({ name: configuration.name, query });
	}
	const definition = configuration as Definition<
		Tx,
		Id,
		Row,
		Schema,
		Key,
		StateKey,
		States[number],
		From,
		To,
		Entry,
		Observation,
		true
	> & { readonly states: States };
	if (
		typeof definition.lock !== "function" ||
		typeof definition.save !== "function" ||
		!Array.isArray(definition.states)
	)
		throw new ContinuantError(
			"DEFINITION",
			"Lifecycle machines require lock, save, and states",
		);
	type State = States[number];
	type Input = OutputOf<Schema>;
	type Event = Extract<keyof From & keyof To, string>;
	type RuntimeContext = PhaseContext<Row, Input, Tx, Id, State, State | null>;
	type RuntimeRule = Rule<
		Row,
		Input,
		Tx,
		Id,
		State,
		Key | StateKey,
		State | null,
		State,
		Observation,
		StateKey
	>;
	const stateKey = definition.state;
	const idKey = definition.key;
	const validStates = new Set<string>(definition.states);
	if (
		!definition.name ||
		validStates.size === 0 ||
		validStates.size !== definition.states.length ||
		Object.is(stateKey, idKey) ||
		definition.states.some((state) => typeof state !== "string")
	) {
		throw new ContinuantError(
			"DEFINITION",
			"States must be nonempty and unique; key and state must differ",
		);
	}
	const observe = definition.observe;
	if (observe !== undefined && typeof observe !== "function")
		throw new ContinuantError("DEFINITION", "observe must be a function");
	if (definition.create !== undefined && typeof definition.create !== "function")
		throw new ContinuantError("DEFINITION", "create must be a function");
	// Capture checks so later configuration edits cannot skip them.
	function checks<Value>(
		value: Readonly<Record<string, (context: Value) => boolean>> | undefined,
	) {
		if (value === undefined)
			return [] as readonly (readonly [string, (context: Value) => boolean])[];
		if (!observe || !value || typeof value !== "object" || Array.isArray(value))
			throw new ContinuantError(
				"DEFINITION",
				"Named checks require observe and a rule object",
			);
		return Object.freeze(
			Object.entries(value).map(([name, check]) => {
				if (!name || typeof check !== "function")
					throw new ContinuantError(
						"DEFINITION",
						"Checks require names and predicate functions",
					);
				return Object.freeze([name, check] as const);
			}),
		);
	}
	const invariants = checks<Readonly<Observation>>(definition.invariants);
	type PostContext = Parameters<NonNullable<RuntimeRule["ensures"]>[string]>[0];
	const rules = new Map<
		string,
		RuntimeRule & {
			readonly checks: readonly (readonly [string, (context: PostContext) => boolean])[];
			readonly observed: boolean;
		}
	>();
	const graph = new Map<State | null, Map<string, State>>();
	for (const state of definition.states) graph.set(state, new Map());
	graph.set(null, new Map());
	for (const event of Object.keys(definition.events)) {
		const rule = definition.events[event] as RuntimeRule | undefined;
		if (
			!rule ||
			!validStates.has(rule.to) ||
			!Array.isArray(rule.from) ||
			rule.from.length === 0
		)
			throw new ContinuantError("DEFINITION", `Invalid transition: ${event}`);
		const sources = new Set<State | null>();
		for (const from of rule.from) {
			if (
				(from === null
					? !definition.create || rule.from.length !== 1
					: !validStates.has(from)) ||
				sources.has(from)
			)
				throw new ContinuantError("DEFINITION", `Invalid source state: ${event}`);
			sources.add(from);
			graph.get(from)?.set(event, rule.to);
		}
		if (Object.hasOwn(rule, "replay"))
			throw new ContinuantError("DEFINITION", "Use idempotency instead of replay");
		const policy = rule.idempotency;
		if (
			policy !== undefined &&
			(!policy ||
				typeof policy !== "object" ||
				typeof policy.identify !== "function" ||
				(policy.handle !== undefined && typeof policy.handle !== "function"))
		)
			throw new ContinuantError("DEFINITION", "Invalid idempotency callbacks");
		const postconditions = checks(rule.ensures);
		// Caller edits must not change the compiled transition metadata.
		rules.set(
			event,
			Object.freeze({
				...rule,
				...(policy
					? {
							idempotency: Object.freeze({
								identify: policy.identify,
								...(policy.handle ? { handle: policy.handle } : {}),
							}),
						}
					: {}),
				from: Object.freeze([...rule.from]),
				checks: postconditions,
				// Observers serve checks, not standalone lifecycle side effects.
				observed: invariants.length > 0 || postconditions.length > 0,
			}),
		);
	}
	const parse = parser(definition.input, definition.validateInput);
	const { audit, lock, save, create, scope } = definition;
	// Shared callbacks see absence when creation is possible.
	const authorize = definition.authorize as
		| ((context: RuntimeContext) => Awaitable<void>)
		| undefined;
	const guard = definition.guard as ((context: RuntimeContext) => Awaitable<void>) | undefined;
	const clock = definition.clock ?? (() => new Date());
	const name = definition.name;
	// Static navigation skips authorization, guards, and persistence.
	function next(
		state: State | Extract<From[keyof From][number], null>,
		event: Event,
	): State | undefined {
		return graph.get(state)?.get(event);
	}
	function verify<Value>(
		rules: readonly (readonly [string, (context: Value) => boolean])[],
		value: Value,
		event: string,
		phase: "before" | "after",
	) {
		for (const [rule, predicate] of rules) {
			let result: unknown;
			try {
				result = predicate(value);
			} catch (cause) {
				throw new InvariantError(name, event, rule, phase, cause);
			}
			// Truthy values and promises do not satisfy synchronous contracts.
			if (result !== true) {
				// Invalid async predicates must not leak rejected promises.
				if (result !== null && (typeof result === "object" || typeof result === "function"))
					void Promise.resolve(result).catch(() => {});
				throw new InvariantError(name, event, rule, phase);
			}
		}
	}
	async function read(context: ObservationContext<Input, Tx, Id>, phase: "before" | "after") {
		try {
			return (await observe?.(context)) as Observation;
		} catch (cause) {
			throw new InvariantError(name, context.event, "$observe", phase, cause);
		}
	}
	function validateResult(value: unknown, id: Id, to: State) {
		if (value === undefined)
			throw new ContinuantError("CONFLICT", "Entity changed before the transition completed");
		if (
			value === null ||
			typeof value !== "object" ||
			!Object.hasOwn(value, stateKey) ||
			!Object.hasOwn(value, idKey) ||
			Reflect.get(value, stateKey) !== to ||
			!Object.is(Reflect.get(value, idKey), id)
		)
			throw new ContinuantError(
				"CONFLICT",
				"Persistence returned an invalid destination or identity",
			);
	}
	function checkSource(
		row: Readonly<Row> | undefined,
		from: State | null,
		event: Event,
		creation: boolean,
	) {
		if (creation && row !== undefined)
			throw new ContinuantError("CONFLICT", "Entity already exists");
		const destination = graph.get(from)?.get(event);
		if (destination === undefined)
			throw new ContinuantError("STATE", "Event is not allowed from the current state");
		return destination;
	}
	async function send<E extends Event>(
		tx: Tx,
		command: Command<
			E,
			InputOf<Schema>,
			Id,
			PersistedContext<
				Result<Row, StateKey, To[E]>,
				Input,
				Tx,
				Id,
				State,
				From[E][number]
			> & {
				readonly event: E;
				readonly to: To[E];
			},
			// Builders cannot widen the payload type accepted by the hook.
			NoInfer<Entry>
		>,
	): Promise<Result<Row, StateKey, To[E]>> {
		// Reject a missing audit hook before any database callbacks.
		const auditEntry = command.auditEntry;
		if (auditEntry !== undefined && (typeof auditEntry !== "function" || !audit))
			throw new ContinuantError(
				"INPUT",
				"auditEntry requires an audit hook and a builder function",
			);
		const rule = rules.get(command.event);
		if (!rule) throw new ContinuantError("STATE", "Unknown event");
		if (typeof command.actor?.id !== "string" || !command.actor.id)
			throw new ContinuantError("INPUT", "Actor identity is required");
		const key = command.idempotencyKey;
		if (rule.idempotency ? typeof key !== "string" || !key : key !== undefined)
			throw new ContinuantError(
				"INPUT",
				"Idempotency keys require an enabled event and a nonempty string",
			);
		const input = (parse ? await parse(command.input) : command.input) as Input;
		const identity = rule.idempotency
			? Object.freeze({
					key: key as string,
					fingerprint: await fingerprint([
						name,
						command.event,
						command.id,
						command.actor,
						input,
					]),
				})
			: undefined;
		// Shared coordination scopes must precede the entity lock.
		if (scope) await scope({ tx, input, actor: command.actor, id: command.id });
		// The caller owns the transaction and its isolation guarantees.
		const row = await lock(tx, command.id);
		const creation = rule.from[0] === null;
		if (!creation && row === undefined)
			throw new ContinuantError("NOT_FOUND", "Entity not found");
		if (
			row !== undefined &&
			(!Object.hasOwn(row, idKey) ||
				!Object.hasOwn(row, stateKey) ||
				!Object.is(Reflect.get(row, idKey), command.id))
		)
			throw new ContinuantError("CONFLICT", "Lock returned an invalid entity");
		const from = row === undefined ? null : (Reflect.get(row, stateKey) as State);

		if (
			rule.idempotency &&
			row !== undefined &&
			(typeof from !== "string" || !validStates.has(from))
		)
			throw new ContinuantError("CONFLICT", "Lock returned an invalid state");
		const to = rule.idempotency ? rule.to : checkSource(row, from, command.event, creation);
		const context: RuntimeContext = {
			tx,
			id: command.id,
			row: row as RuntimeContext["row"],
			input,
			actor: command.actor,
			event: command.event,
			from,
			to,
			now: clock(),
		} as RuntimeContext;
		if (authorize) await authorize(context);
		if (rule.authorize) await rule.authorize(context);
		let idempotency: IdempotencyContext | undefined;
		if (rule.idempotency && identity) {
			const identifyContext = {
				tx,
				id: command.id,
				machine: name,
				event: command.event,
				input,
				actor: command.actor,
				...identity,
			};
			const identified = await rule.idempotency.identify(identifyContext);
			if (
				!identified ||
				typeof identified !== "object" ||
				!Number.isSafeInteger(identified.attempt) ||
				identified.attempt < 1
			)
				throw new ContinuantError(
					"INPUT",
					"identify must return a positive safe integer attempt",
				);
			if (identified.key !== identity.key || identified.fingerprint !== identity.fingerprint)
				throw new ContinuantError(
					"CONFLICT",
					"Idempotency key was reused for a different command",
				);
			idempotency = Object.freeze({
				...identity,
				attempt: identified.attempt,
				isRetry: identified.attempt > 1,
			});
			Reflect.set(context, "idempotency", idempotency);
			const previous = identified.previous;
			if (previous !== undefined) {
				validateResult(previous?.row, command.id, to);
				if (!rule.idempotency.handle)
					throw new ContinuantError("CONFLICT", "Command already completed");
				const result = await rule.idempotency.handle({
					...identifyContext,
					...idempotency,
					previous,
				});
				validateResult(result, command.id, to);
				return result as Result<Row, StateKey, To[E]>;
			}
			checkSource(row, from, command.event, creation);
		}
		const observationContext = rule.observed
			? {
					tx,
					id: command.id,
					input,
					actor: command.actor,
					event: command.event,
					now: context.now,
				}
			: undefined;
		const before = observationContext ? await read(observationContext, "before") : undefined;
		if (observationContext) verify(invariants, before as Observation, command.event, "before");
		if (guard) await guard(context);
		if (rule.guard) await rule.guard(context);
		const patch = rule.patch ? await rule.patch(context) : undefined;
		if (patch)
			for (const key of Object.getOwnPropertyNames(patch)) {
				if (
					key === idKey ||
					key === stateKey ||
					key === "__proto__" ||
					key === "constructor" ||
					key === "prototype"
				)
					throw new ContinuantError("PATCH", "Patch contains a protected field");
			}
		const updated =
			from === null
				? await create?.({
						...context,
						row: undefined,
						from: null,
						patch: patch as Patch<Row> | undefined,
					})
				: await save({
						tx,
						id: command.id,
						row: row as Readonly<Row>,
						from,
						to,
						patch: patch as Patch<Row> | undefined,
						...(idempotency ? { idempotency } : {}),
					});
		validateResult(updated, command.id, to);
		// Reuse the context while exposing the saved row to later hooks.
		Reflect.set(context, "row", updated);
		const persisted = context as unknown as Parameters<
			NonNullable<RuntimeRule["writeRelated"]>
		>[0];
		if (rule.writeRelated) await rule.writeRelated(persisted);
		// Audit after related writes within the caller's transaction.
		if (auditEntry && audit) {
			const entry = await auditEntry(
				context as unknown as PersistedContext<
					Result<Row, StateKey, To[E]>,
					Input,
					Tx,
					Id,
					State,
					From[E][number]
				> & { readonly event: E; readonly to: To[E] },
			);
			await audit({ tx, entry });
		}
		// Re-read persisted facts after every write, including audit.
		if (observationContext) {
			const after = await read(observationContext, "after");
			verify(invariants, after, command.event, "after");
			if (rule.checks.length > 0) {
				// Build one context without copying or exposing the transaction.
				verify(
					rule.checks,
					{
						id: command.id,
						row: updated,
						input,
						actor: command.actor,
						event: command.event,
						from,
						to,
						now: context.now,
						before: before as Observation,
						after,
					} as PostContext,
					command.event,
					"after",
				);
			}
		}
		return updated as unknown as Result<Row, StateKey, To[E]>;
	}
	return Object.freeze({ name, send, query, graph: Object.freeze({ next }) });
}
