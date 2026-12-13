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

const pending = new WeakMap<Database, Promise<void>>();

export function createTransferExample(db: Database) {
	const accounts = db.query<Account, [string]>("SELECT * FROM accounts WHERE id = ?");
	const transfers = db.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?");
	function account(id: string) {
		const row = accounts.get(id);
		if (!row) throw new Error("Missing account");
		return row;
	}
	const machine = defineMachine({
		name: "transfer",
		key: "id",
		state: "status",
		states: ["pending", "completed"],
		lock: ({ id }: { id: string }) => transfers.get(id) ?? undefined,
		authorize: ({ row, actor }) => {
			if (!row || account(row.source).owner !== actor.id) throw new Error("Not authorized");
		},
		observe: ({ id }) => {
			const row = transfers.get(id);
			if (!row) throw new Error("Missing transfer");
			return {
				source: account(row.source),
				destination: account(row.destination),
				amount: row.amount,
			};
		},
		save: ({ id, row, from, to }) => {
			const saved = db.run("UPDATE transfers SET status = ? WHERE id = ? AND status = ?", [
				to,
				id,
				from,
			]);
			if (!saved.changes) return;
			db.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
				row.amount,
				row.source,
			]);
			db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
				row.amount,
				row.destination,
			]);
			return transfers.get(id) ?? undefined;
		},
		events: {
			complete: {
				from: ["pending"],
				to: "completed",
				// The transfer row records completion of this fixed command.
				idempotency: {
					identify: ({ id, key, fingerprint }) => {
						const row = transfers.get(id);
						return {
							key,
							fingerprint,
							attempt: 1,
							...(row?.status === "completed"
								? { previous: { row: { ...row, status: row.status } } }
								: {}),
						};
					},
					handle: ({ previous }) => previous.row,
				},
				guard: ({ row }) => {
					if (row.source === row.destination) throw new Error("Accounts must differ");
					if (!Number.isSafeInteger(row.amount) || row.amount <= 0) {
						throw new Error("Amount must be a positive integer");
					}
					if (account(row.source).balance < row.amount)
						throw new Error("Insufficient funds");
				},
				ensures: {
					debited: ({ before, after }) =>
						after.source.id === before.source.id &&
						after.source.balance === before.source.balance - before.amount,
					credited: ({ before, after }) =>
						after.destination.id === before.destination.id &&
						after.destination.balance === before.destination.balance + before.amount,
				},
			},
		},
		queries: {
			balance: defineQuery({
				input: (value: { id: string }) => value,
				authorize: ({ input, actor }) => {
					const row = account(input.id);
					if (row.owner !== actor.id) throw new Error("Not authorized");
					return row;
				},
				read: ({ access }) => access.balance,
			}),
		},
	});
	function transaction<Value>(work: () => Promise<Value>): Promise<Value> {
		const result = (pending.get(db) ?? Promise.resolve()).then(async () => {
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
		pending.set(
			db,
			result.then(
				() => {},
				() => {},
			),
		);
		return result;
	}
	return {
		transfer: ({ id, actor }: Request) =>
			transaction(() => machine.send({ id, actor, event: "complete", idempotencyKey: id })),
		balance: ({ id, actor }: Request) =>
			transaction(() => machine.query({ query: "balance", input: { id }, actor })),
	};
}

if (import.meta.main) {
	const db = new Database(":memory:");
	try {
		db.exec(`
			CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
			CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
			INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 10);
			INSERT INTO transfers VALUES ('transfer', 'source', 'destination', 30, 'pending');
		`);
		const { transfer, balance } = createTransferExample(db);
		console.log(await transfer({ id: "transfer", actor: { id: "alice" } }));
		console.log(await balance({ id: "source", actor: { id: "alice" } }));
		console.log(await balance({ id: "destination", actor: { id: "bob" } }));
	} finally {
		db.close();
	}
}
