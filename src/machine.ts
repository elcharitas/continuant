import { ContinuantError } from "./errors.js";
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

export type SaveContext<Row, Tx, Id, State extends string> = {
	readonly tx: Tx;
	readonly id: Id;
	readonly row: Readonly<Row>;
	readonly from: State;
	readonly to: State;
	readonly patch: Patch<Row> | undefined;
};

// Each execution borrows its row, input, actor, and transaction.
export interface Context<Row, Input, Tx, Id, State extends string> {
	readonly tx: Tx;
	readonly id: Id;
	readonly row: Readonly<Row>;
	readonly input: Input;
	readonly actor: Actor;
	readonly event: string;
	readonly from: State;
	readonly to: State;
	readonly now: Date;
}

// The audit payload belongs to the application and stays unchanged.
export type AuditContext<Tx, Entry> = {
	readonly tx: Tx;
	readonly entry: Entry;
};

export type Rule<Row, Input, Tx, Id, State extends string, Protected extends keyof Row = never> = {
	readonly from: readonly State[];
	readonly to: State;
	readonly replay?: "conflict";
	readonly authorize?: (context: Context<Row, Input, Tx, Id, State>) => Awaitable<void>;
	readonly guard?: (context: Context<Row, Input, Tx, Id, State>) => Awaitable<void>;
	readonly patch?: (
		context: Context<Row, Input, Tx, Id, State>,
	) => Awaitable<Patch<Row, Protected>>;
	readonly writeRelated?: (context: Context<Row, Input, Tx, Id, State>) => Awaitable<void>;
};

export type Command<Event extends string, Input, Id, AuditEntryContext = never, Entry = never> = {
	readonly id: Id;
	readonly event: Event;
	readonly actor: Actor;
	// With no typed hook, Entry defaults to never and disables auditing.
	readonly auditEntry?: [Entry] extends [never]
		? never
		: (context: AuditEntryContext) => Awaitable<Entry>;
} & (undefined extends Input ? { readonly input?: Input } : { readonly input: Input });

type Result<Row, Key extends keyof Row, State> = Readonly<Omit<Row, Key> & { [K in Key]: State }>;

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

// Infer the row and transaction from the lock callback.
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
	const Events extends Record<
		string,
		Rule<NoInfer<Row>, OutputOf<Schema>, Tx, Id, States[number], Key | StateKey>
	> = Record<
		string,
		Rule<NoInfer<Row>, OutputOf<Schema>, Tx, Id, States[number], Key | StateKey>
	>,
	Entry = never,
>(definition: {
	readonly name: string;
	readonly key: Key;
	readonly state: StateKey;
	readonly states: States;
	readonly lock: (tx: Tx, id: Id) => Awaitable<Row | undefined>;
	readonly save: (
		context: SaveContext<NoInfer<Row>, Tx, Id, States[number]>,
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
		context: Context<NoInfer<Row>, OutputOf<Schema>, Tx, Id, States[number]>,
	) => Awaitable<void>;
	readonly guard?: (
		context: Context<NoInfer<Row>, OutputOf<Schema>, Tx, Id, States[number]>,
	) => Awaitable<void>;
	readonly clock?: () => Date;
	readonly events: Events;
	readonly audit?: (context: AuditContext<Tx, Entry>) => Awaitable<unknown>;
}) {
	type State = States[number];
	type Input = OutputOf<Schema>;
	type Protected = Key | StateKey;
	type Event = Extract<keyof Events, string>;
	const stateKey = definition.state;
	const idKey = definition.key;
	const validStates = new Set<string>(definition.states);
	if (
		!definition.name ||
		validStates.size === 0 ||
		validStates.size !== definition.states.length ||
		Object.is(stateKey, idKey)
	) {
		throw new ContinuantError(
			"DEFINITION",
			"States must be nonempty and unique; key and state must differ",
		);
	}
	const rules = new Map<string, Rule<Row, Input, Tx, Id, State, Protected>>();
	const graph = new Map<string, Map<string, State>>();
	for (const state of definition.states) graph.set(state, new Map());
	for (const event of Object.keys(definition.events)) {
		const rule = definition.events[event];
		if (!rule || !validStates.has(rule.to) || rule.from.length === 0) {
			throw new ContinuantError("DEFINITION", `Invalid transition: ${event}`);
		}
		const sources = new Set<string>();
		for (const from of rule.from) {
			if (!validStates.has(from) || sources.has(from)) {
				throw new ContinuantError("DEFINITION", `Invalid source state: ${event}`);
			}
			sources.add(from);
			graph.get(from)?.set(event, rule.to);
		}
		// Caller edits must not change the compiled transition metadata.
		rules.set(event, Object.freeze({ ...rule, from: Object.freeze([...rule.from]) }));
	}
	const parse = parser(definition.input, definition.validateInput);
	const audit = definition.audit;
	const lock = definition.lock;
	const save = definition.save;
	const scope = definition.scope;
	const authorize = definition.authorize;
	const guard = definition.guard;
	const clock = definition.clock ?? (() => new Date());

	// Static navigation skips authorization, guards, and persistence.
	function next(state: State, event: Event): State | undefined {
		return graph.get(state)?.get(event);
	}

	async function send<E extends Event>(
		tx: Tx,
		command: Command<
			E,
			InputOf<Schema>,
			Id,
			Context<Result<Row, StateKey, Events[E]["to"]>, Input, Tx, Id, State> & {
				readonly event: E;
				readonly to: Events[E]["to"];
			},
			// Builders cannot widen the payload type accepted by the hook.
			NoInfer<Entry>
		>,
	): Promise<Result<Row, StateKey, Events[E]["to"]>> {
		// Reject a missing audit hook before any database callbacks.
		const auditEntry = command.auditEntry;
		if (auditEntry !== undefined && (typeof auditEntry !== "function" || !audit)) {
			throw new ContinuantError(
				"INPUT",
				"auditEntry requires an audit hook and a builder function",
			);
		}
		const rule = rules.get(command.event);
		if (!rule) throw new ContinuantError("STATE", "Unknown event");
		if (typeof command.actor?.id !== "string" || !command.actor.id)
			throw new ContinuantError("INPUT", "Actor identity is required");
		const input = (parse ? await parse(command.input) : command.input) as Input;
		// Shared coordination scopes must precede the entity lock.
		if (scope) await scope({ tx, input, actor: command.actor, id: command.id });
		// The caller owns the transaction and its isolation guarantees.
		const row = await lock(tx, command.id);
		if (!row) throw new ContinuantError("NOT_FOUND", "Entity not found");
		if (
			!Object.hasOwn(row, idKey) ||
			!Object.hasOwn(row, stateKey) ||
			!Object.is(Reflect.get(row, idKey), command.id)
		) {
			throw new ContinuantError("CONFLICT", "Lock returned an invalid entity");
		}
		const from = Reflect.get(row, stateKey) as State;
		const to = next(from, command.event);
		if (to === undefined)
			throw new ContinuantError("STATE", "Event is not allowed from the current state");
		const context: Context<Row, Input, Tx, Id, State> = {
			tx,
			id: command.id,
			row,
			input,
			actor: command.actor,
			event: command.event,
			from,
			to,
			now: clock(),
		};
		if (authorize) await authorize(context);
		if (rule.authorize) await rule.authorize(context);
		if (guard) await guard(context);
		if (rule.guard) await rule.guard(context);
		const patch = rule.patch ? await rule.patch(context) : undefined;
		if (patch) {
			for (const key of Object.keys(patch)) {
				if (
					key === idKey ||
					key === stateKey ||
					key === "__proto__" ||
					key === "constructor" ||
					key === "prototype"
				)
					throw new ContinuantError("PATCH", "Patch contains a protected field");
			}
		}
		const updated = await save({
			tx,
			id: command.id,
			row,
			from,
			to,
			patch: patch as Patch<Row> | undefined,
		});
		// A missing result reports a failed conditional write.
		if (!updated)
			throw new ContinuantError("CONFLICT", "Entity changed before the transition completed");
		if (
			Reflect.get(updated, stateKey) !== to ||
			!Object.is(Reflect.get(updated, idKey), Reflect.get(row, idKey))
		) {
			throw new ContinuantError(
				"CONFLICT",
				"Save returned an invalid destination or identity",
			);
		}
		// Reuse the context while exposing the saved row to later hooks.
		if (rule.writeRelated || auditEntry) Reflect.set(context, "row", updated);
		if (rule.writeRelated) {
			await rule.writeRelated(context);
		}
		// Audit after related writes within the caller's transaction.
		if (auditEntry && audit) {
			const entry = await auditEntry(
				context as typeof context & {
					row: Result<Row, StateKey, Events[E]["to"]>;
					event: E;
					to: Events[E]["to"];
				},
			);
			await audit({ tx, entry });
		}
		return updated as unknown as Result<Row, StateKey, Events[E]["to"]>;
	}

	return Object.freeze({ name: definition.name, send, graph: Object.freeze({ next }) });
}
