// @bun
// .check/agent-text/blind/s04/transfer.ts
import { Database } from "bun:sqlite";
import { defineMachine, defineQuery } from "continuant";
function createTransferExample(db) {
  const account = (tx, id) => {
    const row = tx.query("SELECT * FROM accounts WHERE id = ?").get(id);
    if (!row)
      throw new Error("Account not found");
    return row;
  };
  const load = (tx, id) => tx.query("SELECT * FROM transfers WHERE id = ?").get(id) ?? undefined;
  const machine = defineMachine({
    name: "transfer",
    key: "id",
    state: "status",
    states: ["pending", "completed"],
    input: (tx) => tx,
    lock: ({ input: tx, id }) => load(tx, id),
    authorize: ({ input: tx, row, actor }) => {
      if (account(tx, row.source).owner !== actor.id)
        throw new Error("Not authorized");
    },
    observe: ({ input: tx, id }) => {
      const row = load(tx, id);
      if (!row)
        throw new Error("Transfer not found");
      return {
        row,
        source: account(tx, row.source).balance,
        destination: account(tx, row.destination).balance
      };
    },
    save: ({ input: tx, id, row, from, to }) => {
      tx.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
        row.amount,
        row.source
      ]);
      tx.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
        row.amount,
        row.destination
      ]);
      const result = tx.run("UPDATE transfers SET status = ? WHERE id = ? AND status = ?", [
        to,
        id,
        from
      ]);
      return result.changes ? load(tx, id) : undefined;
    },
    events: {
      complete: {
        from: ["pending"],
        to: "completed",
        idempotency: {
          input: () => {
            return;
          },
          identify: ({ input: tx, id, key, fingerprint }) => {
            const row = tx.query("SELECT * FROM transfers WHERE id = ? AND status = 'completed'").get(id);
            return {
              key,
              fingerprint,
              attempt: row ? 2 : 1,
              ...row && { previous: { row } }
            };
          },
          handle: ({ previous }) => previous.row
        },
        guard: ({ input: tx, row }) => {
          if (row.source === row.destination)
            throw new Error("Accounts must differ");
          if (!Number.isSafeInteger(row.amount) || row.amount <= 0)
            throw new Error("Invalid amount");
          if (account(tx, row.source).balance < row.amount)
            throw new Error("Insufficient funds");
        },
        ensures: {
          transferred: ({ before, after }) => after.row.status === "completed" && after.row.source === before.row.source && after.row.destination === before.row.destination && after.row.amount === before.row.amount && after.source === before.source - before.row.amount && after.destination === before.destination + before.row.amount
        }
      }
    },
    queries: {
      balance: defineQuery({
        input: (id) => id,
        authorize: ({ input: id, actor }) => {
          const row = account(db, id);
          if (row.owner !== actor.id)
            throw new Error("Not authorized");
          return row;
        },
        read: ({ access }) => access.balance
      })
    }
  });
  let tail = Promise.resolve();
  function transaction(work) {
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
    tail = result.then(() => {}, () => {});
    return result;
  }
  return {
    transfer: ({ id, actor }) => transaction(() => machine.send({ input: db, id, actor, event: "complete", idempotencyKey: id })),
    balance: ({ id, actor }) => transaction(() => machine.query({ query: "balance", input: id, actor }))
  };
}
if (import.meta.main) {
  const db = new Database(":memory:");
  db.exec(`
		CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
		CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL,
			amount INTEGER NOT NULL, status TEXT NOT NULL);
		INSERT INTO accounts VALUES ('source', 'alice', 100), ('destination', 'bob', 20);
		INSERT INTO transfers VALUES ('example', 'source', 'destination', 30, 'pending');
	`);
  const app = createTransferExample(db);
  console.log(await app.transfer({ id: "example", actor: { id: "alice" } }));
  console.log(await app.balance({ id: "source", actor: { id: "alice" } }));
  db.close();
}
export {
  createTransferExample
};
