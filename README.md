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
  lock: ({ id }: { id: string }) => rows.get(id),
  save: ({ id, from, to }) => {
    if (rows.get(id)?.status !== from) return;
    const row = { id, status: to };
    rows.set(id, row);
    return row;
  },
  events: { approve: { from: ["pending"], to: "approved" } },
});

const row = await reviews.send({
  id: "42", event: "approve", actor: { id: "reviewer" },
});
// row.status is inferred as "approved".
```

State values may be strings, enums, or objects. Their declaration order defines the hierarchy: events may stay at the same rank or advance, and backward edges are rejected. Ordinary objects and arrays match by contents; native runtime objects use identity.

Use `authorize`, `guard`, and `ensures` to define business requirements. Declare external work through `continuant/effects`.

`input` is application-defined and optional. Its parser returns the value shared by lifecycle callbacks. It can contain business values, dependencies, or a transaction if needed. No storage handle is required. For database transactions, your application owns locking, rollback, and commit.

[Documentation](https://elcharitas.github.io/continuant/) · [Agent guide](skills/continuant/SKILL.md) · [Adoption and guarantees](skills/continuant/references/adoption.md).

Development: `bun test`, `bun run typecheck`, `bun run build`.
