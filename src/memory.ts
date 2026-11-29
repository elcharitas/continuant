import { ContinuantError } from "./errors.js";
import type { Store } from "./types.js";

export interface MemoryTransaction {
	readonly kind: "continuant.memory";
}

type TransactionState<Row> = { pending: Map<unknown, Readonly<Row>>; active: boolean };

export function createMemoryStore<
	Row extends object,
	Key extends keyof Row & string,
	StateKey extends keyof Row & string,
>(options: { readonly key: Key; readonly state: StateKey; readonly rows: readonly Row[] }) {
	type Id = Row[Key];
	const rows = new Map<Id, Readonly<Row>>();
	for (const row of options.rows) {
		if (rows.has(row[options.key]))
			throw new ContinuantError("DEFINITION", "Duplicate memory row key");
		rows.set(row[options.key], row);
	}
	const transactions = new WeakMap<MemoryTransaction, TransactionState<Row>>();
	let tail = Promise.resolve();
	const columns: Record<string, string> = Object.create(null);
	for (const row of options.rows) {
		for (const key of Object.keys(row)) columns[key] = key;
	}
	columns[options.key] = options.key;
	columns[options.state] = options.state;
	const table = Object.freeze(columns) as { readonly [P in keyof Row]: P } & {
		readonly $inferSelect: Row;
	};

	function active(tx: MemoryTransaction) {
		const state = transactions.get(tx);
		if (!state?.active)
			throw new ContinuantError(
				"CONFLICT",
				"Transaction is inactive or belongs to another store",
			);
		return state;
	}

	const store: Store<Row, MemoryTransaction, Id, string> = {
		lock(tx, id) {
			const state = active(tx);
			return state.pending.get(id) ?? rows.get(id);
		},
		save(tx, id, expected, from, to, patch) {
			const state = active(tx);
			const current = state.pending.get(id) ?? rows.get(id);
			if (current !== expected || Reflect.get(current, options.state) !== from)
				return undefined;
			const updated = Object.assign({}, current, patch, { [options.state]: to }) as Row;
			state.pending.set(id, updated);
			return updated;
		},
	};

	async function transaction<Result>(
		run: (tx: MemoryTransaction) => Result | PromiseLike<Result>,
	): Promise<Result> {
		const previous = tail;
		let release: () => void = () => {};
		tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		const tx: MemoryTransaction = Object.freeze({ kind: "continuant.memory" });
		const state: TransactionState<Row> = { pending: new Map(), active: true };
		transactions.set(tx, state);
		try {
			const result = await run(tx);
			for (const [id, row] of state.pending) rows.set(id as Id, row);
			return result;
		} finally {
			state.active = false;
			release();
		}
	}

	return Object.freeze({
		table,
		store,
		transaction,
		get: (id: Id): Readonly<Row> | undefined => rows.get(id),
	});
}
