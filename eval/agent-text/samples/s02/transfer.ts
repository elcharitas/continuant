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

export function createTransferExample(db: Database) {
	const accounts = db.query<Account, [string]>("SELECT * FROM accounts WHERE id = ?");
	const transfers = db.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?");
	function account(id: string) {
		const row = accounts.get(id);
		if (!row) throw new Error("Missing account");
		return row;
	}

	// Serialize calls sharing this connection, including balance reads.
	let tail = Promise.resolve();
	function transaction<Value>(work: () => Promise<Value>): Promise<Value> {
		const result = tail.then(async () => {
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
		tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	const balance = defineQuery({
		input: (id: string) => id,
		authorize: ({ input: id, actor }) => {
			const row = account(id);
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
		save: ({ id, row, from, to }) => {
			if (from === "completed") return row;
			const saved = db
				.query<Transfer, [string, string, string]>(
					"UPDATE transfers SET status = ? WHERE id = ? AND status = ? RETURNING *",
				)
				.get(to, id, from);
			if (!saved) return;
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
		observe: ({ id }) => {
			const row = transfers.get(id);
			if (!row) throw new Error("Missing transfer");
			return {
				source: account(row.source).balance,
				destination: account(row.destination).balance,
			};
		},
		events: {
			complete: {
				from: ["pending", "completed"],
				to: "completed",
				guard: ({ row }) => {
					if (row.source === row.destination) throw new Error("Same account");
					if (!Number.isSafeInteger(row.amount) || row.amount <= 0) {
						throw new Error("Invalid amount");
					}
					if (row.status === "pending" && account(row.source).balance < row.amount) {
						throw new Error("Insufficient funds");
					}
				},
				ensures: {
					debited: ({ before, after, row, from }) =>
						after.source === before.source - (from === "pending" ? row.amount : 0),
					credited: ({ before, after, row, from }) =>
						after.destination ===
						before.destination + (from === "pending" ? row.amount : 0),
				},
			},
		},
		queries: { balance },
	});
	return {
		transfer: ({ id, actor }: Request) =>
			transaction(() => machine.send({ id, actor, event: "complete" })),
		balance: ({ id, actor }: Request) =>
			transaction(() => machine.query({ query: "balance", input: id, actor })),
	};
}

if (import.meta.main) {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
		CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
		INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 0);
		INSERT INTO transfers VALUES ('payment', 'source', 'destination', 25, 'pending');
	`);
	const example = createTransferExample(db);
	console.log(await example.transfer({ id: "payment", actor: { id: "alice" } }));
	console.log(await example.balance({ id: "source", actor: { id: "alice" } }));
	console.log(await example.balance({ id: "destination", actor: { id: "bob" } }));
	db.close();
}
