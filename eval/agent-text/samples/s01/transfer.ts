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

const transactions = new WeakMap<Database, Promise<unknown>>();

function transaction<Value>(db: Database, work: () => Promise<Value>) {
	const result = (transactions.get(db) ?? Promise.resolve()).then(async () => {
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
	transactions.set(
		db,
		result.catch(() => {}),
	);
	return result;
}

export function createTransferExample(db: Database) {
	function account(tx: Database, id: string) {
		const row = tx.query<Account, [string]>("SELECT * FROM accounts WHERE id = ?").get(id);
		if (!row) throw new Error("Account not found");
		return row;
	}
	function transferRow(tx: Database, id: string) {
		return tx.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?").get(id);
	}
	const machine = defineMachine({
		name: "transfer",
		key: "id",
		state: "status",
		states: ["pending", "completed"],
		input: (tx: Database) => tx,
		lock: ({ input: tx, id }: { input: Database; id: string }) =>
			transferRow(tx, id) ?? undefined,
		authorize: ({ input: tx, row, actor }) => {
			if (account(tx, row.source).owner !== actor.id) throw new Error("Not authorized");
			account(tx, row.destination);
		},
		guard: ({ input: tx, row }) => {
			if (row.source === row.destination) throw new Error("Accounts must differ");
			if (!Number.isSafeInteger(row.amount) || row.amount <= 0)
				throw new Error("Invalid amount");
			if (account(tx, row.source).balance < row.amount) throw new Error("Insufficient funds");
		},
		save: ({ input: tx, id, row, from, to }) => {
			tx.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
				row.amount,
				row.source,
			]);
			tx.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
				row.amount,
				row.destination,
			]);
			return (
				tx
					.query<Transfer, [string, string, string]>(
						"UPDATE transfers SET status = ? WHERE id = ? AND status = ? RETURNING *",
					)
					.get(to, id, from) ?? undefined
			);
		},
		observe: ({ input: tx, id }) => {
			const row = transferRow(tx, id);
			if (!row) throw new Error("Transfer not found");
			return {
				...row,
				debit: account(tx, row.source).balance,
				credit: account(tx, row.destination).balance,
			};
		},
		events: {
			complete: {
				from: ["pending"],
				to: "completed",
				idempotency: {
					input: () => undefined,
					identify: ({ input: tx, id, key, fingerprint }) => {
						const row = transferRow(tx, id);
						return {
							key,
							fingerprint,
							attempt: row?.status === "completed" ? 2 : 1,
							...(row?.status === "completed"
								? { previous: { row: { ...row, status: "completed" as const } } }
								: {}),
						};
					},
					handle: ({ previous }) => previous.row,
				},
				ensures: {
					transferred: ({ before, after }) =>
						after.status === "completed" &&
						after.source === before.source &&
						after.destination === before.destination &&
						after.amount === before.amount &&
						Number.isSafeInteger(after.debit) &&
						Number.isSafeInteger(after.credit) &&
						after.debit === before.debit - before.amount &&
						after.credit === before.credit + before.amount,
				},
			},
		},
		queries: {
			balance: defineQuery({
				input: (value: { tx: Database; id: string }) => value,
				authorize: ({ input: { tx, id }, actor }) => {
					const row = account(tx, id);
					if (row.owner !== actor.id) throw new Error("Not authorized");
					return row;
				},
				read: ({ access }) => access.balance,
			}),
		},
	});
	return {
		transfer: ({ id, actor }: Request) =>
			transaction(db, () =>
				machine.send({ input: db, id, actor, event: "complete", idempotencyKey: id }),
			),
		balance: ({ id, actor }: Request) =>
			transaction(db, () =>
				machine.query({ input: { tx: db, id }, actor, query: "balance" }),
			),
	};
}

export async function runExample() {
	const db = new Database(":memory:");
	try {
		db.exec(`
			CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
			CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
			INSERT INTO accounts VALUES ('alice', 'alice', 100), ('bob', 'bob', 20);
			INSERT INTO transfers VALUES ('gift', 'alice', 'bob', 30, 'pending');
		`);
		const { transfer, balance } = createTransferExample(db);
		const actor = { id: "alice" };
		const row = await transfer({ id: "gift", actor });
		await transfer({ id: "gift", actor });
		return { transfer: row, balance: await balance({ id: "alice", actor }) };
	} finally {
		db.close();
	}
}

if (import.meta.main) console.log(await runExample());
