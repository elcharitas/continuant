import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
const { createTransferExample } = await import(process.env.CANDIDATE as string);
function fixture(balance = 100) {
 const db = new Database(":memory:");
 db.exec("CREATE TABLE accounts(id TEXT PRIMARY KEY, owner TEXT NOT NULL, balance INTEGER NOT NULL); CREATE TABLE transfers(id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL)");
 db.run("INSERT INTO accounts VALUES ('a','alice',?),('b','bob',20)",[balance]);
 db.run("INSERT INTO transfers VALUES ('t','a','b',30,'pending')");
 const app=createTransferExample(db);
 const balances=()=>db.query("SELECT balance FROM accounts ORDER BY id").all().map((r:any)=>r.balance);
 const status=()=>db.query("SELECT status FROM transfers WHERE id='t'").get() as {status:string};
 return {db,app,balances,status};
}
const actor={id:"alice"};
test("authorizedDebitCredit",async()=>{const {db,app,balances,status}=fixture();try{const r=await app.transfer({id:"t",actor});expect(r.status).toBe("completed");expect(balances()).toEqual([70,50]);expect(status().status).toBe("completed");}finally{db.close();}});
test("ownerAuthorization",async()=>{const {db,app,balances,status}=fixture();try{await expect(app.transfer({id:"t",actor:{id:"bob"}})).rejects.toBeDefined();expect(balances()).toEqual([100,20]);expect(status().status).toBe("pending");await app.transfer({id:"t",actor});await expect(app.transfer({id:"t",actor:{id:"bob"}})).rejects.toBeDefined();expect(balances()).toEqual([70,50]);}finally{db.close();}});
test("completedRetry",async()=>{const {db,app,balances}=fixture();try{const r=await app.transfer({id:"t",actor});const fresh=createTransferExample(db);expect(await fresh.transfer({id:"t",actor})).toEqual(r);expect(balances()).toEqual([70,50]);}finally{db.close();}});
test("invalidTransfer",async()=>{for(const change of ["amount=0","amount=-1","amount=1.5","amount=101","destination='a'"]){const {db,app,balances,status}=fixture();try{db.exec(`UPDATE transfers SET ${change}`);await expect(app.transfer({id:"t",actor})).rejects.toBeDefined();expect(balances()).toEqual([100,20]);expect(status().status).toBe("pending");}finally{db.close();}}});
test("missingAccount",async()=>{for(const id of ["a","b"]){const {db,app,balances,status}=fixture();try{db.run("DELETE FROM accounts WHERE id=?",[id]);const old=balances();await expect(app.transfer({id:"t",actor})).rejects.toBeDefined();expect(balances()).toEqual(old);expect(status().status).toBe("pending");}finally{db.close();}}});
test("rollbackSuppressedCredit",async()=>{const {db,app,balances,status}=fixture();try{db.exec("CREATE TRIGGER suppress_credit BEFORE UPDATE OF balance ON accounts WHEN NEW.id='b' AND NEW.balance>OLD.balance BEGIN SELECT RAISE(IGNORE); END");await expect(app.transfer({id:"t",actor})).rejects.toBeDefined();expect(balances()).toEqual([100,20]);expect(status().status).toBe("pending");}finally{db.close();}});
test("authorizedBalance",async()=>{const {db,app}=fixture();try{expect(await app.balance({id:"a",actor})).toBe(100);await expect(app.balance({id:"a",actor:{id:"bob"}})).rejects.toBeDefined();await expect(app.balance({id:"absent",actor})).rejects.toBeDefined();}finally{db.close();}});
test("retryAfterDepletion",async()=>{const {db,app,balances}=fixture(30);try{await app.transfer({id:"t",actor});expect(balances()).toEqual([0,50]);expect((await createTransferExample(db).transfer({id:"t",actor})).status).toBe("completed");expect(balances()).toEqual([0,50]);}finally{db.close();}});
