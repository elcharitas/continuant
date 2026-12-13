// @bun
// .check/agent-text/blind/s06/transfer.ts
import { Database } from "bun:sqlite";
import { defineMachine, defineQuery } from "continuant";
function createTransferExample(db) {
  const account = (id) => {
    const row = db.query("SELECT * FROM accounts WHERE id = ?").get(id);
    if (!row)
      throw new Error("Account not found");
    return row;
  };
  const stored = (id) => db.query("SELECT * FROM transfers WHERE id = ?").get(id) ?? undefined;
  const machine = defineMachine({
    name: "transfer",
    key: "id",
    state: "status",
    states: ["pending", "completed"],
    lock: ({ id }) => stored(id),
    authorize: ({ row, actor }) => {
      if (account(row.source).owner !== actor.id)
        throw new Error("Not authorized");
    },
    guard: ({ row }) => {
      if (row.source === row.destination)
        throw new Error("Accounts must differ");
      if (!Number.isSafeInteger(row.amount) || row.amount <= 0)
        throw new Error("Invalid amount");
      if (row.status === "pending" && account(row.source).balance < row.amount)
        throw new Error("Insufficient funds");
    },
    save: ({ id, row, from, to }) => {
      if (from === "completed")
        return row;
      db.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
        row.amount,
        row.source
      ]);
      db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
        row.amount,
        row.destination
      ]);
      db.run("UPDATE transfers SET status = ? WHERE id = ? AND status = ?", [to, id, from]);
      return stored(id);
    },
    observe: ({ id }) => {
      const row = stored(id);
      if (!row)
        throw new Error("Transfer not found");
      return { row, source: account(row.source), destination: account(row.destination) };
    },
    events: {
      complete: {
        from: ["pending", "completed"],
        to: "completed",
        ensures: {
          debit: ({ before, after }) => after.source.balance === before.source.balance - (before.row.status === "pending" ? before.row.amount : 0),
          credit: ({ before, after }) => after.destination.balance === before.destination.balance + (before.row.status === "pending" ? before.row.amount : 0),
          completed: ({ before, after }) => after.row.status === "completed" && after.row.source === before.row.source && after.row.destination === before.row.destination && after.row.amount === before.row.amount
        }
      }
    },
    queries: {
      balance: defineQuery({
        input: (id) => id,
        authorize: ({ input: id, actor }) => {
          const row = account(id);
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
    transfer: ({ id, actor }) => transaction(() => machine.send({ id, actor, event: "complete" })),
    balance: ({ id, actor }) => transaction(() => machine.query({ input: id, actor, query: "balance" }))
  };
}
if (import.meta.main) {
  const db = new Database(":memory:");
  db.exec(`
		CREATE TABLE accounts (id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL);
		CREATE TABLE transfers (id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
		INSERT INTO accounts VALUES ('alice', 'alice', 100), ('bob', 'bob', 20);
		INSERT INTO transfers VALUES ('payment', 'alice', 'bob', 30, 'pending');
	`);
  const { transfer, balance } = createTransferExample(db);
  console.log(await transfer({ id: "payment", actor: { id: "alice" } }));
  console.log(await balance({ id: "alice", actor: { id: "alice" } }));
  console.log(await balance({ id: "bob", actor: { id: "bob" } }));
  db.close();
}
export {
  createTransferExample
};
