# Continuant

**Continuity preservation for machine-driven APIs.**

Typed events, guarded transitions, and conditional persistence. Zero dependencies. Portable ESM with inferred TypeScript types.

```ts
import { defineMachine } from "continuant";
import { createMemoryStore } from "continuant/memory";

const memory = createMemoryStore({
	key: "id",
	state: "status",
	rows: [{ id: "42", status: "pending" }],
});

const requests = defineMachine({
	name: "request",
	table: memory.table,
	key: memory.table.id,
	state: memory.table.status,
	states: ["pending", "approved", "rejected"],
	store: memory.store,
	events: {
		approve: { from: ["pending"], to: "approved" },
		reject: { from: ["pending"], to: "rejected" },
	},
});

const row = await memory.transaction((tx) => requests.send(tx, {
	id: "42",
	event: "approve",
	actor: { id: "reviewer" },
}));
// row.status is inferred as "approved".
```

For a database, supply a `Store` adapter. It must lock rows, enforce conditional writes, and roll back failures. Run `send` and audit/related writes in one transaction. Competing writers must share the same coordination scope.

Inputs support `Standard Schema`, parsers, or an explicit `validateInput`. Continuant borrows rows, inputs, and actors by reference; treat them as immutable. The memory adapter serializes transactions and uses shallow copy-on-write for rollback. `graph.next` navigates the static graph only; it does not run guards.

`continuant/effects` coordinates provider calls through an injected durable journal. The journal must persist immutable operation identity, fence leases, and commit completion with business writes atomically. Unknown outcomes require reconciliation. Provider idempotency remains necessary.

Develop with Bun 1.4.3+: `bun test`, `bun run typecheck`, `bun run build`.
