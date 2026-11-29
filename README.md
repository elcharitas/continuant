# Continuant

**Continuity preservation for machine-driven APIs.**

Typed events, guarded transitions, and conditional persistence. Zero-dependency core. Portable ESM with inferred TypeScript types.

Use your existing Drizzle database and tables:

```ts
import { defineMachine } from "continuant/drizzle";
import { db, requests } from "./database";

const reviews = defineMachine({
	name: "review",
	table: requests,
	key: requests.id,
	state: requests.status,
	states: ["pending", "approved", "rejected"],
	events: {
		approve: {
			from: ["pending"],
			to: "approved",
			patch: ({ actor }) => ({ reviewedBy: actor.id }),
		},
		reject: { from: ["pending"], to: "rejected" },
	},
});

const row = await db.transaction((tx) => reviews.send(tx, {
	id: "42",
	event: "approve",
	actor: { id: "reviewer" },
}));
// row.status is inferred as "approved".
```

`continuant/drizzle` uses your installed `drizzle-orm` (0.45.4+ within 0.45). It supports PostgreSQL tables and transactions, locks rows, and persists transitions automatically. No store configuration or application factory. Keys must have a non-null, single-column primary or unique constraint.

Guards and `writeRelated` receive the same transaction for native Drizzle queries. Keep audit and related writes in that transaction, and let failures roll it back. Use `rowScope({ table, key })` to coordinate competing writers.

Inputs support `Standard Schema`, parsers, or `validateInput`. Continuant borrows rows, inputs, and actors by reference; treat them as immutable. `graph.next` navigates the static graph only. The root entry supports custom stores; `continuant/memory` provides an in-process reference store. `continuant/effects` provides durable-effect coordination through a journal.

Develop with Bun: `bun test`, `bun run typecheck`, `bun run build`. The optional SQL suite is `bun test ./test/drizzle.ts` with Drizzle and `@electric-sql/pglite` available.
