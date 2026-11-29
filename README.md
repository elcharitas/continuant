# Continuant

**Continuity preservation for machine-driven APIs.**

Guarded transitions with inferred TypeScript types. Zero dependencies. Your machine owns its database operations.

This example uses the application's Drizzle queries. Continuant has no ORM imports.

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

`lock` returns a row or `undefined`; `save` returns the saved row or `undefined` on conflict. The database must enforce locking or equivalent isolation, conditional persistence, and rollback. Use stable scalar identity fields.

Row and transaction types come from `lock`. Add `authorize`, `guard`, and `writeRelated` callbacks for business rules. Keep related and audit writes in the caller's transaction, propagate failures, and await commit before returning success. Use `scope` for coordination locks shared by competing writers.

An optional `audit({ tx, entry })` hook defines your audit payload type. Pass `auditEntry` to `.send()` to build a matching entry from the saved row and transition context. Omit it for unaudited calls. Auditing runs after related writes in the same transaction; failures propagate. A builder without a hook fails instead of silently dropping an entry.

Inputs support `Standard Schema`, parsers, or `validateInput`. Treat borrowed rows, inputs, and actors as immutable. Continuant rejects patches to key, state, and prototype fields; your persistence callback validates other fields. `graph.next` navigates the static graph only.

`continuant/effects` coordinates durable provider work through an application-owned journal. The journal must fence claims and commit completion with business writes atomically. Provider idempotency and reconciliation remain necessary.

Develop with Bun: `bun test`, `bun run typecheck`, `bun run build`.
