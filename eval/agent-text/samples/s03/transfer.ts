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
	const transfers = db.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?");
	const accounts = db.query<Account, [string]>("SELECT * FROM accounts WHERE id = ?");
	function account(id: string) {
		const row = accounts.get(id);
		if (!row) throw new Error("Account not found");
		return row;
	}
	const balance = defineQuery({
		input: (value: { id: string }) => value,
		authorize: ({ input, actor }) => {
			const row = account(input.id);
			if (row.owner !== actor.id) throw new Error("Not authorized");
			return row;
		},
		read: ({ access }) => access.balance,
	});
	const machine = defineMachine({
		name: "transfer",
		key: "id",
		state: "status",
		states: ["pending", "completed"],
		lock: ({ id }: { id: string }) => transfers.get(id) ?? undefined,
		authorize: ({ row, actor }) => {
			if (account(row.source).owner !== actor.id) throw new Error("Not authorized");
		},
		guard: ({ row }) => {
			if (row.source === row.destination) throw new Error("Accounts must differ");
			if (!Number.isSafeInteger(row.amount) || row.amount <= 0)
				throw new Error("Invalid amount");
			account(row.destination);
			if (row.status === "pending" && account(row.source).balance < row.amount)
				throw new Error("Insufficient funds");
		},
		save: ({ id, row, from, to }) => {
			if (row.status === "completed") return row;
			const accepted = db.run("UPDATE transfers SET status = ? WHERE id = ? AND status = ?", [
				to,
				id,
				from,
			]);
			if (!accepted.changes) return;
			db.run("UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?", [
				row.amount,
				row.source,
				row.amount,
			]);
			db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
				row.amount,
				row.destination,
			]);
			return transfers.get(id) ?? undefined;
		},
		observe: ({ id }) => {
			const row = transfers.get(id);
			if (!row) throw new Error("Transfer not found");
			return {
				...row,
				sourceBalance: account(row.source).balance,
				destinationBalance: account(row.destination).balance,
			};
		},
		events: {
			complete: {
				from: ["pending", "completed"],
				to: "completed",
				ensures: {
					settled: ({ before, after }) => {
						const amount = before.status === "pending" ? before.amount : 0;
						return (
							after.status === "completed" &&
							after.source === before.source &&
							after.destination === before.destination &&
							after.amount === before.amount &&
							after.sourceBalance === before.sourceBalance - amount &&
							after.destinationBalance === before.destinationBalance + amount
						);
					},
				},
			},
		},
		queries: { balance },
	});
	return {
		transfer: ({ id, actor }: Request) =>
			transaction(db, () => machine.send({ id, actor, event: "complete" })),
		balance: ({ id, actor }: Request) =>
			transaction(db, () => machine.query({ query: "balance", input: { id }, actor })),
	};
}

if (import.meta.main) {
	const db = new Database(":memory:");
	try {
		db.exec(`
			CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
			CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
			INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 0);
			INSERT INTO transfers VALUES ('transfer', 'source', 'destination', 25, 'pending');
		`);
		const example = createTransferExample(db);
		console.log(await example.transfer({ id: "transfer", actor: { id: "alice" } }));
		console.log(await example.balance({ id: "source", actor: { id: "alice" } }));
	} finally {
		db.close();
	}
}
