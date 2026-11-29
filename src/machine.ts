import { ContinuantError } from "./errors.js";
import type {
	Actor,
	Awaitable,
	Command,
	Context,
	InputOf,
	OutputOf,
	Patch,
	RowOf,
	Rule,
	Store,
	Table,
} from "./types.js";

export type Definition<T extends Table, Schema, Tx, Id, State extends string> = {
	readonly name: string;
	readonly table: T;
	readonly key: unknown;
	readonly state: unknown;
	readonly states: readonly State[];
	readonly input?: Schema;
	readonly validateInput?: (input: unknown) => Awaitable<OutputOf<Schema>>;
	readonly store: Store<RowOf<T>, Tx, Id, State>;
	readonly scope?: (context: {
		readonly tx: Tx;
		readonly input: OutputOf<Schema>;
		readonly actor: Actor;
		readonly id: Id;
	}) => Awaitable<void>;
	readonly authorize?: (
		context: Context<RowOf<T>, OutputOf<Schema>, Tx, Id, State>,
	) => Awaitable<void>;
	readonly guard?: (
		context: Context<RowOf<T>, OutputOf<Schema>, Tx, Id, State>,
	) => Awaitable<void>;
	readonly clock?: () => Date;
};

export type Column<T extends Table> =
	| T[Extract<keyof RowOf<T>, keyof T>]
	| Extract<keyof RowOf<T>, string>;
export type Field<T extends Table, C> = C extends keyof RowOf<T>
	? C
	: {
			[K in Extract<keyof RowOf<T>, keyof T>]: T[K] extends C ? K : never;
		}[Extract<keyof RowOf<T>, keyof T>];
type Result<Row, Key extends keyof Row, State> = Readonly<Omit<Row, Key> & { [K in Key]: State }>;

function columnName(table: object, column: unknown): string {
	if (typeof column === "string" && Object.hasOwn(table, column)) return column;
	for (const key of Object.keys(table)) {
		if (Reflect.get(table, key) === column) return key;
	}
	throw new ContinuantError("DEFINITION", "Column must belong to the supplied table");
}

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
		return (value: unknown) => parse.call(schema, value);
	}
	throw new ContinuantError(
		"DEFINITION",
		"Supply validateInput for schemas without a runtime parser",
	);
}

export function defineMachine<
	const T extends Table,
	Schema = undefined,
	Tx = unknown,
	Id = string,
	const States extends readonly string[] = readonly string[],
	const KeyColumn extends Column<T> = Column<T>,
	const StateColumn extends Column<T> = Column<T>,
	const Events extends Record<
		string,
		Rule<
			RowOf<T>,
			OutputOf<Schema>,
			Tx,
			Id,
			States[number],
			Field<T, KeyColumn> | Field<T, StateColumn>
		>
	> = Record<
		string,
		Rule<
			RowOf<T>,
			OutputOf<Schema>,
			Tx,
			Id,
			States[number],
			Field<T, KeyColumn> | Field<T, StateColumn>
		>
	>,
>(
	definition: Definition<T, Schema, Tx, Id, States[number]> & {
		readonly states: States;
		readonly key: KeyColumn;
		readonly state: StateColumn;
		readonly events: Events;
	},
) {
	type State = States[number];
	type Row = RowOf<T>;
	type Input = OutputOf<Schema>;
	type Protected = Field<T, KeyColumn> | Field<T, StateColumn>;
	type Event = Extract<keyof Events, string>;
	const stateKey = columnName(definition.table, definition.state);
	const idKey = columnName(definition.table, definition.key);
	const validStates = new Set<string>(definition.states);
	if (
		!definition.name ||
		validStates.size === 0 ||
		validStates.size !== definition.states.length ||
		stateKey === idKey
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
		rules.set(event, Object.freeze({ ...rule, from: Object.freeze([...rule.from]) }));
	}
	const parse = parser(definition.input, definition.validateInput);
	const store = definition.store;
	const scope = definition.scope;
	const authorize = definition.authorize;
	const guard = definition.guard;
	const clock = definition.clock ?? (() => new Date());
	const patchKeys = new Set(Object.keys(definition.table));
	patchKeys.delete(stateKey);
	patchKeys.delete(idKey);

	function next(state: State, event: Event): State | undefined {
		return graph.get(state)?.get(event);
	}

	async function send<E extends Event>(
		tx: Tx,
		command: Command<E, InputOf<Schema>, Id>,
	): Promise<Result<Row, Field<T, StateColumn>, Events[E]["to"]>> {
		const rule = rules.get(command.event);
		if (!rule) throw new ContinuantError("STATE", "Unknown event");
		if (typeof command.actor?.id !== "string" || !command.actor.id)
			throw new ContinuantError("INPUT", "Actor identity is required");
		const input = (parse ? await parse(command.input) : command.input) as Input;
		if (scope) await scope({ tx, input, actor: command.actor, id: command.id });
		const row = await store.lock(tx, command.id);
		if (!row) throw new ContinuantError("NOT_FOUND", "Entity not found");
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
				if (!patchKeys.has(key))
					throw new ContinuantError(
						"PATCH",
						"Patch contains a protected or unknown column",
					);
			}
		}
		const updated = await store.save(
			tx,
			command.id,
			row,
			from,
			to,
			patch as Patch<Row> | undefined,
		);
		if (!updated)
			throw new ContinuantError("CONFLICT", "Entity changed before the transition completed");
		if (
			Reflect.get(updated, stateKey) !== to ||
			!Object.is(Reflect.get(updated, idKey), Reflect.get(row, idKey))
		) {
			throw new ContinuantError(
				"CONFLICT",
				"Store returned an invalid destination or identity",
			);
		}
		if (rule.writeRelated) {
			Reflect.set(context, "row", updated);
			await rule.writeRelated(context);
		}
		return updated as unknown as Result<Row, Field<T, StateColumn>, Events[E]["to"]>;
	}

	return Object.freeze({ name: definition.name, send, graph: Object.freeze({ next }) });
}
