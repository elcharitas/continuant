# Continuant

**Continuity preservation for machine-driven APIs.**

Guarded transitions with inferred TypeScript types. Zero dependencies. Your machine owns its database operations.

```ts
import { defineMachine } from "continuant";
import { and, eq } from "drizzle-orm";
import { db, requests } from "./database";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const reviews = defineMachine({
 name: "review",
 key: "id",
 state: "status",
 states: ["pending", "approved", "rejected"],
 lock: async (tx: Tx, id: string) => {
  const [row] = await tx.select().from(requests)
   .where(eq(requests.id, id)).limit(1).for("update");
  return row;
 },
 save: async ({ tx, id, from, to, patch }) => {
  const [row] = await tx.update(requests).set({ ...patch, status: to })
   .where(and(eq(requests.id, id), eq(requests.status, from))).returning();
  return row;
 },
 events: {
  approve: { from: ["pending"], to: "approved" },
  reject: { from: ["pending"], to: "rejected" },
 },
});

const row = await db.transaction((tx) => reviews.send(tx, {
 id: "42", event: "approve", actor: { id: "reviewer" },
}));
// row.status is inferred as "approved".
```

Types come from `lock`. Use `authorize`, `guard`, and `writeRelated` for business rules. Optional creation uses `create` with `from: [null]`.

Add `observe` to read persisted facts, `invariants` for machine-wide checks, and event `ensures` to check transition results. Optional auditing pairs the machine's `audit` hook with per-call `auditEntry`.

The caller owns the transaction, locking, and rollback. Keep related and audit writes in that transaction, propagate failures, and await commit before returning success.

`continuant/effects` supports durable provider work through an application-owned journal.

Develop with Bun: `bun test`, `bun run typecheck`, `bun run build`.
