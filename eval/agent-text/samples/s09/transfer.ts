import { Database } from "bun:sqlite";
import { defineMachine, defineQuery } from "continuant";

type Account = { id: string; owner: string; balance: number };
type Transfer = {
	id: string;
	source: string;
	destination: string;
	amount: number;
	status: "pending" | "completed";
};
type Request = { id: string; actor: { id: string } };

const queues = new WeakMap<Database, Promise<unknown>>();

function transaction<Value>(db: Database, work: () => Promise<Value>): Promise<Value> {
	const result = (queues.get(db) ?? Promise.resolve()).then(async () => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const value = await work();
			db.exec("COMMIT");
			return value;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	});
	queues.set(
		db,
		result.catch(() => {}),
	);
	return result;
}

export function createTransferExample(db: Database) {
	function account(id: string) {
		const row = db.query<Account, [string]>("SELECT * FROM accounts WHERE id = ?").get(id);
		if (!row) throw new Error("Account not found");
		return row;
	}
	function recorded(id: string) {
		return db.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?").get(id);
	}
	function owned(id: string, actor: { id: string }) {
		const row = account(id);
		if (row.owner !== actor.id) throw new Error("Not authorized");
		return row;
	}
	const machine = defineMachine({
		name: "transfer",
		key: "id",
		state: "status",
		states: ["pending", "completed"],
		lock: ({ id }: { id: string }) => recorded(id) ?? undefined,
		authorize: ({ row, actor }) => {
			owned(row.source, actor);
		},
		guard: ({ row }) => {
			if (row.source === row.destination) throw new Error("Accounts must differ");
			if (!Number.isSafeInteger(row.amount) || row.amount <= 0) {
				throw new Error("Invalid amount");
			}
			if (account(row.source).balance < row.amount) throw new Error("Insufficient funds");
		},
		save: ({ id, row, from, to }) => {
			const changed = db.run("UPDATE transfers SET status = ? WHERE id = ? AND status = ?", [
				to,
				id,
				from,
			]);
			if (!changed.changes) return undefined;
			db.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
				row.amount,
				row.source,
			]);
			db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
				row.amount,
				row.destination,
			]);
			return recorded(id) ?? undefined;
		},
		observe: ({ id }) => {
			const row = recorded(id);
			if (!row) throw new Error("Transfer not found");
			return {
				row,
				source: account(row.source).balance,
				destination: account(row.destination).balance,
			};
		},
		events: {
			complete: {
				from: ["pending"],
				to: "completed",
				idempotency: {
					identify: ({ id, key, fingerprint }) => {
						const row = recorded(id);
						return row?.status === "completed"
							? {
									key,
									fingerprint,
									attempt: 2,
									previous: { row: { ...row, status: row.status } },
								}
							: { key, fingerprint, attempt: 1 };
					},
					handle: ({ previous }) => previous.row,
				},
				ensures: {
					debited: ({ before, after }) =>
						after.source === before.source - before.row.amount,
					credited: ({ before, after }) =>
						after.destination === before.destination + before.row.amount,
					preserved: ({ before, after }) =>
						after.row.source === before.row.source &&
						after.row.destination === before.row.destination &&
						after.row.amount === before.row.amount,
				},
			},
		},
		queries: {
			balance: defineQuery({
				input: (id: string) => id,
				authorize: ({ input, actor }) => owned(input, actor),
				read: ({ access }) => access.balance,
			}),
		},
	});
	return {
		transfer: ({ id, actor }: Request) =>
			transaction(db, () =>
				machine.send({ id, actor, event: "complete", idempotencyKey: id }),
			),
		balance: ({ id, actor }: Request) =>
			transaction(db, () => machine.query({ query: "balance", input: id, actor })),
	};
}

if (import.meta.main) {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
		CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL,
			amount INTEGER NOT NULL, status TEXT NOT NULL);
		INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 20);
		INSERT INTO transfers VALUES ('transfer', 'source', 'destination', 30, 'pending');
	`);
	try {
		const { transfer, balance } = createTransferExample(db);
		console.log(await transfer({ id: "transfer", actor: { id: "alice" } }));
		console.log(await balance({ id: "source", actor: { id: "alice" } }));
	} finally {
		db.close();
	}
}
