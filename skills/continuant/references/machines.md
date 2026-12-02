# Machines and storage

## Start with the business transition

Choose the entity identity, state field, allowed states, and events. An event names a business action and declares its permitted sources and destination.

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
```

Continuant infers the result's `status` as `"approved"`. This Map example demonstrates the API; it supplies no multi-write rollback or cross-process coordination.

## Let the callbacks supply types

The example annotates `lock` with its application storage type and identity. Its row return supplies the remaining machine types. A typed audit hook supplies the audit payload. For effects, the input validator supplies the raw and parsed input types.

Keep application domain and storage types where they already belong. Avoid separate source/destination maps, observation interfaces, and positional generic arguments that repeat an inline machine definition. Use an explicit boundary annotation when inference lacks information; do not cast callback contexts or previous results to make errors disappear.

## Supply the application's storage rules

- `lock({ tx, id })` returns the existing row or `undefined` when absent. Do not filter it to the event's allowed source state: a completed retry may load a later valid state. Declare those valid stored states and let the event graph restrict fresh transitions. Continuant does not add a database lock around the callback.
- `save(context)` conditionally updates the loaded source to the declared destination. Return the saved row, or `undefined` when the update conflicts.
- `create(context)` inserts an absent entity. An event with `from: [null]` requires it. Return the created row, or `undefined` on conflict.
- Writers receive parsed `input`, `actor`, `event`, `now`, and any idempotency metadata. Perform all related business writes there.
- `patch` supplies business-field updates. Continuant protects identity, state, and prototype fields; the writer applies the destination state.
- Borrowed row, input, actor, and transaction references are immutable by contract. Return a new row when updating in-memory state.

Pass the application's data store object as `tx`. An immediate store needs no commit step. If the application uses database transactions, it owns rollback and must await commit before returning success. Continuant does not start or commit transactions. Use `scope` for shared coordination before the entity lock when a requirement crosses entities. It runs before idempotency lookup. Put fresh-operation business preconditions in guards so changing state does not prevent a completed command from returning its recorded response.

## Identify command retries

Enable an event's `idempotency` when repeating the same command should reuse a recorded result. Each such command supplies `idempotencyKey`.

The application implements `identify({ tx, key, fingerprint, ... })`. Coordinate that key atomically, echo the generated identity, and return a positive safe integer `attempt`. Include `previous: { row }` only when the command completed. Record the result with the business writes under the store's consistency rules. When writes are transactional, a failed transition must roll back the command result too.

An optional `handle({ previous, ... })` returns the previous destination row or throws. Without a handler, a completed duplicate conflicts. Authorization still runs; a handled duplicate skips guards, business writers, audit, and transition checks. The success hook can report the effect names again. Preparation validates the existing operation records and does not recreate missing work.

Continuant generates fingerprints from command data. Do not add a fingerprint input or a separate replay executor.

## Queries and auditing

`machine.query({ tx, query, actor, input })` parses input, awaits query authorization, reads, and checks query `ensures`. Query authorization can return typed `access` for `read`. Query-only definitions need no transition writers.

Configure `audit({ tx, entry })` on the machine and optionally supply `auditEntry(context)` on a command. Continuant constructs and persists that payload after business writes and effect preparation, before final checks. Omitting the builder skips auditing for that call.

`graph.next(state, event)` is a static lookup. Use `send` to execute the transition and its requirements.


When a query has inline `ensures`, TypeScript can infer `result` as `unknown` if the reader's parameters also rely on inference. Type the reader at the storage boundary; a return annotation alone does not resolve this compiler limitation:

```ts
queries: {
  list: {
    read: ({ tx }: { tx: typeof rows }) => [...tx.values()],
    ensures: {
      identified: ({ result }) => result.every(row => row.id.length > 0),
    },
  },
},
```

The result and predicate parameters remain inferred. Add the input, actor, or access fields to that boundary only when the reader uses them.
