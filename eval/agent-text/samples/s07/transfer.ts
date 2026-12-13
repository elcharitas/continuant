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

// Serialize callers sharing a connection across asynchronous hooks.
function transaction<Value>(db: Database, work: () => Promise<Value>) {
	const result = (async () => {
		await transactions.get(db);
		db.exec("BEGIN IMMEDIATE");
		try {
			const value = await work();
			db.exec("COMMIT");
			return value;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	})();
	transactions.set(
		db,
		result.catch(() => {}),
	);
	return result;
}

export function createTransferExample(db: Database) {
	const account = (id: string) => {
		const row = db.query<Account, [string]>("SELECT * FROM accounts WHERE id = ?").get(id);
		if (!row) throw new Error("Account not found");
		return row;
	};
	const load = (id: string) =>
		db.query<Transfer, [string]>("SELECT * FROM transfers WHERE id = ?").get(id) ?? undefined;
	const machine = defineMachine({
		name: "transfer",
		key: "id",
		state: "status",
		states: ["pending", "completed"],
		lock: ({ id }: { id: string }) => load(id),
		authorize: ({ row, actor }) => {
			if (account(row.source).owner !== actor.id) throw new Error("Not authorized");
		},
		observe: ({ id }) => {
			const row = load(id);
			if (!row) throw new Error("Transfer not found");
			return {
				...row,
				sourceBalance: account(row.source).balance,
				destinationBalance: account(row.destination).balance,
			};
		},
		save: ({ id, row, from, to }) => {
			db.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
				row.amount,
				row.source,
			]);
			db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
				row.amount,
				row.destination,
			]);
			return (
				db
					.query<Transfer, [string, string, string]>(
						"UPDATE transfers SET status = ? WHERE id = ? AND status = ? RETURNING *",
					)
					.get(to, id, from) ?? undefined
			);
		},
		events: {
			complete: {
				from: ["pending"],
				to: "completed",
				idempotency: {
					identify: ({ id, key, fingerprint }) => {
						const row = load(id);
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
				guard: ({ row }) => {
					if (row.source === row.destination) throw new Error("Accounts must differ");
					if (!Number.isSafeInteger(row.amount) || row.amount <= 0) {
						throw new Error("Invalid amount");
					}
					const source = account(row.source);
					const destination = account(row.destination);
					if (
						!Number.isSafeInteger(source.balance) ||
						!Number.isSafeInteger(destination.balance) ||
						!Number.isSafeInteger(destination.balance + row.amount)
					) {
						throw new Error("Balance exceeds safe integer range");
					}
					if (source.balance < row.amount) {
						throw new Error("Insufficient funds");
					}
				},
				ensures: {
					balancesUpdated: ({ before, after }) =>
						after.sourceBalance === before.sourceBalance - before.amount &&
						after.destinationBalance === before.destinationBalance + before.amount &&
						after.status === "completed" &&
						after.source === before.source &&
						after.destination === before.destination &&
						after.amount === before.amount,
				},
			},
		},
		queries: {
			balance: defineQuery({
				input: (id: string) => id,
				authorize: ({ input: id, actor }) => {
					const row = account(id);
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
				machine.send({ id, actor, event: "complete", idempotencyKey: id }),
			),
		balance: ({ id, actor }: Request) =>
			transaction(db, () => machine.query({ query: "balance", input: id, actor })),
	};
}

export async function runExample() {
	const db = new Database(":memory:");
	try {
		db.exec(`
			CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
			CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL,
				destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
			INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 20);
			INSERT INTO transfers VALUES ('transfer', 'source', 'destination', 30, 'pending');
		`);
		const { transfer, balance } = createTransferExample(db);
		const row = await transfer({ id: "transfer", actor: { id: "alice" } });
		return {
			row,
			source: await balance({ id: "source", actor: { id: "alice" } }),
			destination: await balance({ id: "destination", actor: { id: "bob" } }),
		};
	} finally {
		db.close();
	}
}

if (import.meta.main) console.log(await runExample());
