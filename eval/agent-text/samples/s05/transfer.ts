import { Database } from "bun:sqlite";
import { type Actor, defineMachine, defineQuery } from "continuant";

type Account = { id: string; owner: string; balance: number };
type Transfer = {
	id: string;
	source: string;
	destination: string;
	amount: number;
	status: "pending" | "completed";
};
type Request = { id: string; actor: Actor };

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
	function ownedAccount(id: string, actor: Actor) {
		const row = account(id);
		if (row.owner !== actor.id) throw new Error("Not authorized");
		return row;
	}
	function load(id: string) {
		return (
			db.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?").get(id) ??
			undefined
		);
	}
	const machine = defineMachine({
		name: "transfer",
		key: "id",
		state: "status",
		states: ["pending", "completed"],
		lock: ({ id }: { id: string }) => load(id),
		authorize: ({ row, actor }) => {
			ownedAccount(row.source, actor);
		},
		observe: ({ id }) => {
			const row = load(id);
			if (!row) throw new Error("Transfer not found");
			return {
				source: account(row.source).balance,
				destination: account(row.destination).balance,
			};
		},
		save: ({ id, row, from, to }) => {
			if (from === "completed") return load(id);
			db.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
				row.amount,
				row.source,
			]);
			db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
				row.amount,
				row.destination,
			]);
			db.run("UPDATE transfers SET status = ? WHERE id = ? AND status = ?", [to, id, from]);
			return load(id);
		},
		events: {
			complete: {
				from: ["pending", "completed"],
				to: "completed",
				guard: ({ row, from }) => {
					if (from === "completed") return;
					if (row.source === row.destination) throw new Error("Accounts must differ");
					if (!Number.isSafeInteger(row.amount) || row.amount <= 0)
						throw new Error("Invalid amount");
					if (account(row.source).balance < row.amount)
						throw new Error("Insufficient funds");
				},
				ensures: {
					debited: ({ before, after, row, from }) =>
						after.source === before.source - (from === "completed" ? 0 : row.amount),
					credited: ({ before, after, row, from }) =>
						after.destination ===
						before.destination + (from === "completed" ? 0 : row.amount),
				},
			},
		},
		queries: {
			balance: defineQuery({
				input: (value: { id: string }) => value,
				authorize: ({ input, actor }) => ownedAccount(input.id, actor),
				read: ({ access }) => access.balance,
			}),
		},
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
	db.exec(`
		CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
		CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL,
			amount INTEGER NOT NULL, status TEXT NOT NULL);
		INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 20);
		INSERT INTO transfers VALUES ('payment', 'source', 'destination', 30, 'pending');
	`);
	try {
		const { transfer, balance } = createTransferExample(db);
		console.log(await transfer({ id: "payment", actor: { id: "alice" } }));
		console.log(await balance({ id: "source", actor: { id: "alice" } }));
	} finally {
		db.close();
	}
}
