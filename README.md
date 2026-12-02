# Continuant

Continuant is a machine-driven API that makes business rules provable within declared boundaries. The code itself is the proof, requiring fewer tests and no separate proofs, with invariants and API requirements defined through `ensures`.

```sh
bun add continuant
```

```ts
import { defineMachine } from "continuant";

const rows = new Map<string, { id: string; status: "pending" | "approved" }>();
rows.set("42", { id: "42", status: "pending" });

const reviews = defineMachine({
  name: "review",
  key: "id",
  state: "status",
  states: ["pending", "approved"],
  lock: ({ tx, id }: { tx: typeof rows; id: string }) => tx.get(id),
  save: ({ tx, id, from, to }) => {
    if (tx.get(id)?.status !== from) return;
    const row = { id, status: to };
    tx.set(id, row);
    return row;
  },
  events: { approve: { from: ["pending"], to: "approved" } },
});

const row = await reviews.send({ tx: rows,
  id: "42", event: "approve", actor: { id: "reviewer" },
});
// row.status is inferred as "approved".
```

Use `authorize`, `guard`, and `ensures` to define business requirements. Declare external work through `continuant/effects`.

`tx` is your storage context, from an in-memory store to a database transaction. Immediate stores need no commit step. For database transactions, your application owns locking, rollback, and commit.

[Documentation](https://elcharitas.github.io/continuant/) · [Agent guide](skills/continuant/SKILL.md).

Development: `bun test`, `bun run typecheck`, `bun run build`.
