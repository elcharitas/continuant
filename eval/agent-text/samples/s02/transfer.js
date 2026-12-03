// @bun
// .check/agent-text/blind/s02/transfer.ts
import { Database } from "bun:sqlite";
import { defineMachine, defineQuery } from "continuant";
function createTransferExample(db) {
  const accounts = db.query("SELECT * FROM accounts WHERE id = ?");
  const transfers = db.query("SELECT * FROM transfers WHERE id = ?");
  function account(id) {
    const row = accounts.get(id);
    if (!row)
      throw new Error("Missing account");
    return row;
  }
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
  const balance = defineQuery({
    input: (id) => id,
    authorize: ({ input: id, actor }) => {
      const row = account(id);
      if (row.owner !== actor.id)
        throw new Error("Not authorized");
      return row;
    },
    read: ({ access }) => access.balance
  });
  const machine = defineMachine({
    name: "transfer",
    key: "id",
    state: "status",
    states: ["pending", "completed"],
    lock: ({ id }) => transfers.get(id) ?? undefined,
    authorize: ({ row, actor }) => {
      if (account(row.source).owner !== actor.id)
        throw new Error("Not authorized");
    },
    save: ({ id, row, from, to }) => {
      if (from === "completed")
        return row;
      const saved = db.query("UPDATE transfers SET status = ? WHERE id = ? AND status = ? RETURNING *").get(to, id, from);
      if (!saved)
        return;
      db.run("UPDATE accounts SET balance = balance - ? WHERE id = ?", [
        row.amount,
        row.source
      ]);
      db.run("UPDATE accounts SET balance = balance + ? WHERE id = ?", [
        row.amount,
        row.destination
      ]);
      return transfers.get(id) ?? undefined;
    },
    observe: ({ id }) => {
      const row = transfers.get(id);
      if (!row)
        throw new Error("Missing transfer");
      return {
        source: account(row.source).balance,
        destination: account(row.destination).balance
      };
    },
    events: {
      complete: {
        from: ["pending", "completed"],
        to: "completed",
        guard: ({ row }) => {
          if (row.source === row.destination)
            throw new Error("Same account");
          if (!Number.isSafeInteger(row.amount) || row.amount <= 0) {
            throw new Error("Invalid amount");
          }
          if (row.status === "pending" && account(row.source).balance < row.amount) {
            throw new Error("Insufficient funds");
          }
        },
        ensures: {
          debited: ({ before, after, row, from }) => after.source === before.source - (from === "pending" ? row.amount : 0),
          credited: ({ before, after, row, from }) => after.destination === before.destination + (from === "pending" ? row.amount : 0)
        }
      }
    },
    queries: { balance }
  });
  return {
    transfer: ({ id, actor }) => transaction(() => machine.send({ id, actor, event: "complete" })),
    balance: ({ id, actor }) => transaction(() => machine.query({ query: "balance", input: id, actor }))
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
export {
  createTransferExample
};
