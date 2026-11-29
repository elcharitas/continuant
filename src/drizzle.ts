import { and, eq, getTableColumns } from "drizzle-orm";
import type { GetColumnData } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import type {
	PgColumn,
	PgQueryResultHKT,
	PgTable,
	PgTransaction,
	PgUpdateSetSource,
} from "drizzle-orm/pg-core";
import { ContinuantError } from "./errors.js";
import { defineMachine as compileMachine } from "./machine.js";
import type { Column, Definition, Field } from "./machine.js";
import type { OutputOf, RowOf, Rule, Store } from "./types.js";

export type DrizzleTransaction = Pick<
	PgTransaction<PgQueryResultHKT>,
	| "select"
	| "selectDistinct"
	| "selectDistinctOn"
	| "insert"
	| "update"
	| "delete"
	| "execute"
	| "rollback"
	| "with"
	| "$with"
	| "$count"
	| "setTransaction"
>;

function assertTransaction(tx: DrizzleTransaction) {
	if (typeof tx?.rollback !== "function") {
		throw new ContinuantError("INPUT", "Pass an active Drizzle transaction to send or lock");
	}
}

function validateKey(table: PgTable, key: PgColumn) {
	if (key.table !== table || !key.notNull) {
		throw new ContinuantError(
			"DEFINITION",
			"Key must be a non-null column of the supplied table",
		);
	}
	const config = getTableConfig(table);
	const unique =
		key.primary ||
		key.isUnique ||
		config.primaryKeys.some(
			(constraint) =>
				constraint.columns.length === 1 && constraint.columns[0]?.name === key.name,
		) ||
		config.uniqueConstraints.some(
			(constraint) =>
				constraint.columns.length === 1 && constraint.columns[0]?.name === key.name,
		) ||
		config.indexes.some(({ config: index }) => {
			const column = index.columns[0];
			return (
				index.unique &&
				!index.where &&
				index.columns.length === 1 &&
				column !== undefined &&
				"name" in column &&
				column.name === key.name
			);
		});
	if (!unique)
		throw new ContinuantError(
			"DEFINITION",
			"Key must have a single-column primary or unique constraint",
		);
}

export function defineMachine<
	const T extends PgTable,
	const Key extends Column<T> & PgColumn,
	const StateColumn extends Column<T> & PgColumn,
	Schema = undefined,
	Tx extends DrizzleTransaction = DrizzleTransaction,
	const States extends readonly Extract<GetColumnData<StateColumn>, string>[] = readonly Extract<
		GetColumnData<StateColumn>,
		string
	>[],
	const Events extends Record<
		string,
		Rule<
			RowOf<T>,
			OutputOf<Schema>,
			Tx,
			GetColumnData<Key>,
			States[number],
			Field<T, Key> | Field<T, StateColumn>
		>
	> = Record<
		string,
		Rule<
			RowOf<T>,
			OutputOf<Schema>,
			Tx,
			GetColumnData<Key>,
			States[number],
			Field<T, Key> | Field<T, StateColumn>
		>
	>,
>(
	definition: Omit<Definition<T, Schema, Tx, GetColumnData<Key>, States[number]>, "store"> & {
		readonly key: Key;
		readonly state: StateColumn;
		readonly states: States;
		readonly events: Events;
	},
) {
	validateKey(definition.table, definition.key);
	if (definition.state.table !== definition.table || definition.state.generated) {
		throw new ContinuantError(
			"DEFINITION",
			"State must be a writable column of the supplied table",
		);
	}
	const table: PgTable = definition.table;
	const key = definition.key;
	const state = definition.state;
	const columns = getTableColumns(table);
	const stateName = Object.keys(columns).find(
		(name) => (Reflect.get(columns, name) as unknown) === state,
	);
	if (!stateName) throw new ContinuantError("DEFINITION", "State column was not found");
	const writable = new Set(Object.keys(columns));
	for (const name of writable) {
		const column = Reflect.get(columns, name) as PgColumn;
		if (column === key || column === state || column.generated) writable.delete(name);
	}
	const store: Store<RowOf<T>, Tx, GetColumnData<Key>, States[number]> = {
		async lock(tx, id) {
			assertTransaction(tx);
			const [row] = await tx.select().from(table).where(eq(key, id)).limit(1).for("update");
			return row as RowOf<T> | undefined;
		},
		async save(tx, id, _current, from, to, patch) {
			if (patch) {
				for (const name of Object.keys(patch)) {
					if (!writable.has(name))
						throw new ContinuantError(
							"PATCH",
							"Patch contains a protected or unknown column",
						);
				}
			}
			const values = { ...patch, [stateName]: to } as PgUpdateSetSource<PgTable>;
			const [row] = await tx
				.update(table)
				.set(values)
				.where(and(eq(key, id), eq(state, from)))
				.returning();
			return row as RowOf<T> | undefined;
		},
	};
	return compileMachine<T, Schema, Tx, GetColumnData<Key>, States, Key, StateColumn, Events>({
		...definition,
		store,
	});
}

export function rowScope<const T extends PgTable, const Key extends PgColumn>(options: {
	readonly table: T;
	readonly key: Key;
}) {
	validateKey(options.table, options.key);
	const table: PgTable = options.table;
	const key = options.key;
	return Object.freeze({
		async lock(tx: DrizzleTransaction, id: GetColumnData<Key>): Promise<void> {
			assertTransaction(tx);
			const [row] = await tx
				.select({ key })
				.from(table)
				.where(eq(key, id))
				.limit(1)
				.for("update");
			if (!row) throw new ContinuantError("NOT_FOUND", "Coordination scope not found");
		},
	});
}

export { ContinuantError } from "./errors.js";
