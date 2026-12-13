import { Database } from "bun:sqlite";

export type Row = { id: string; status: string; reviewedBy: string; count: number };
export type Transaction = { readonly connection: Database };

// Queue one real SQLite connection to model serialized transactions.
export function createDatabase() {
	const connection = new Database(":memory:");
	connection.exec(
		"CREATE TABLE requests (id TEXT PRIMARY KEY, status TEXT NOT NULL, reviewedBy TEXT NOT NULL, count INTEGER NOT NULL)",
	);
	connection.run("INSERT INTO requests VALUES (?, ?, ?, ?)", ["request", "pending", "", 0]);
	const active = new WeakSet<Transaction>();
	let tail = Promise.resolve();
	let loaded: Row | undefined;
	const select = connection.query<Row, [string]>("SELECT * FROM requests WHERE id = ?");
	// The source-state condition belongs in the database write.
	const update = connection.query<Row, [string, string, number, string, string]>(
		"UPDATE requests SET status = ?, reviewedBy = ?, count = ? WHERE id = ? AND status = ? RETURNING *",
	);
	function check(tx: Transaction) {
		if (!active.has(tx)) throw new Error("Inactive transaction");
	}
	return {
		get: (id: string) => select.get(id) ?? undefined,
		get loaded() {
			return loaded;
		},
		lock({ input: { tx }, id }: { input: { tx: Transaction; value: unknown }; id: string }) {
			check(tx);
			loaded = select.get(id) ?? undefined;
			return loaded;
		},
		save({
			input: { tx },
			id,
			row,
			from,
			to,
			patch,
		}: {
			input: { tx: Transaction; value: unknown };
			id: string;
			row: Readonly<Row>;
			from: string;
			to: string;
			patch: Readonly<Partial<Row>> | undefined;
		}) {
			check(tx);
			return (
				update.get(
					to,
					patch?.reviewedBy ?? row.reviewedBy,
					patch?.count ?? row.count,
					id,
					from,
				) ?? undefined
			);
		},
		transaction<Result>(
			run: (tx: Transaction) => Result | PromiseLike<Result>,
		): Promise<Result> {
			const result = tail.then(() => {
				connection.exec("BEGIN IMMEDIATE");
				const tx = { connection };
				active.add(tx);
				return Promise.resolve()
					.then(() => run(tx))
					.then(
						(value) => {
							connection.exec("COMMIT");
							active.delete(tx);
							return value;
						},
						(error) => {
							connection.exec("ROLLBACK");
							active.delete(tx);
							throw error;
						},
					);
			});
			// Release the queue even when a caller receives a failure.
			tail = result.then(
				() => {},
				() => {},
			);
			return result;
		},
	};
}
