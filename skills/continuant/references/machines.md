# Machines and storage

## Start with the business transition

For a migration, start with [adoption and guarantee ownership](adoption.md). Choose the entity identity, state field, allowed states, and events. An event names a business action and declares its permitted sources and destination. Use one definition for the full lifecycle, including valid waiting, uncertain, recovered, and terminal states.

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
```

Continuant infers the result's `status` as `"approved"`. This Map example demonstrates the API; it supplies no multi-write rollback or cross-process coordination.

## Let the callbacks supply types

The example annotates `lock` with its identity type. Its row return supplies the remaining machine types. A typed audit hook supplies the audit payload. For effects, the input validator supplies the raw and parsed input types.

Keep application domain and storage types where they already belong. Avoid separate source/destination maps, observation interfaces, and positional generic arguments that repeat an inline machine definition. Use an explicit boundary annotation when inference lacks information; do not cast callback contexts or previous results to make errors disappear.

## Supply the application's storage rules

- `lock({ input, id })` returns the existing row or `undefined` when absent. Do not filter it to the event's allowed source state: a completed retry may load a later valid state. Declare those valid stored states and let the event graph restrict fresh transitions. Continuant does not add a database lock around the callback.
- `save(context)` conditionally updates the loaded source to the declared destination. Return the saved row, or `undefined` when the update conflicts.
- `create(context)` inserts an absent entity. An event with `from: [null]` requires it. Return the created row, or `undefined` on conflict.
- Writers receive parsed `input`, `actor`, `event`, `now`, and any idempotency metadata. Perform all related business writes there.
- `patch` supplies business-field updates. Continuant protects identity, state, and prototype fields; the writer applies the destination state.
- Borrowed row, input, actor, and transaction references are immutable by contract. Return a new row when updating in-memory state.

Input has no required shape. It may contain business values, dependencies, or a transaction, and a machine may omit input entirely. All lifecycle callbacks receive the same parsed input. Validation failure stops execution before storage callbacks. An immediate store needs no commit step. If the application uses database transactions, it owns rollback and must await commit before returning success. Continuant does not start or commit transactions. Use `scope` for shared coordination before the entity lock when a requirement crosses entities. It runs before idempotency lookup. Put fresh-operation business preconditions in guards so changing state does not prevent a completed command from returning its recorded response.

## Identify command retries

Enable an event's `idempotency` when repeating the same command should reuse a recorded result. Each such command supplies `idempotencyKey`.

The application implements `identify({ input, key, fingerprint, ... })`. Coordinate that key atomically, echo the generated identity, and return a positive safe integer `attempt`. Include `previous: { row }` only when the command completed. Record the result with the business writes under the store's consistency rules. When writes are transactional, a failed transition must roll back the command result too.

An optional `handle({ previous, ... })` returns the previous destination row or throws. Without a handler, a completed duplicate conflicts. Authorization still runs; a handled duplicate skips guards, business writers, audit, and transition checks. The success hook can report the effect names again. Preparation validates the existing operation records and does not recreate missing work.

Continuant generates fingerprints from command data. If parsed input contains resources, configure `idempotency.input: input => ({ amount: input.amount })` to select stable business values. All selected values, the actor, entity, machine, and event remain part of the fingerprint. The projection must cover the business values that distinguish commands; it does not change lifecycle input.

## Queries and auditing

`machine.query({ query, actor, input })` parses input, awaits query authorization, reads, and checks query `ensures`. Query authorization can return typed `access` for `read`. Query-only definitions need no transition writers.

Configure `audit({ input, entry })` on the machine and optionally supply `auditEntry(context)` on a command. Continuant constructs and persists that payload after business writes and effect preparation, before final checks. Omitting the builder skips auditing for that call.

`graph.next(state, event)` is a static lookup. Use `send` to execute the transition and its requirements.


Use the optional `defineQuery` helper to infer parsed input, authorization access, and the read result before placing the query in a machine:

```ts
import { defineMachine, defineQuery } from "continuant";

const rows = new Map<string, { id: string; ownerId: string; title: string }>();
rows.set("42", { id: "42", ownerId: "alice", title: "Example" });

const find = defineQuery({
  input: (value: { id: string }) => value.id,
  authorize: ({ input, actor }) => {
    const row = rows.get(input);
    if (!row || row.ownerId !== actor.id) throw new Error("Forbidden");
    return row;
  },
  read: ({ access }) => ({ id: access.id, title: access.title }),
});

const records = defineMachine({
  name: "records",
  queries: { find },
});

const record = await records.query({
  query: "find",
  actor: { id: "alice" },
  input: { id: "42" },
});
// record: { id: string; title: string }
```

`read` receives `{ actor, input, access, query }`: `input` is the parsed value and `access` is the awaited authorization result. Without an authorizer, `access` is `undefined`. Input may also be omitted. The helper infers the awaited read result in synchronous `ensures` predicates and preserves the schema's raw caller input type.

`defineQuery` returns the definition unchanged. The machine still owns validation, authorization, reading, and postconditions. Existing inline definitions remain supported; when their callback inference needs a boundary, use the helper or explicitly type the reader's context at the storage boundary.

## Ordered state values

`states` accepts application-defined values, including strings, numeric or string enums, and objects. Array order defines the hierarchy. An event may stay at its source rank or advance to a later rank. A declaration that moves backward fails when the machine is defined. Events still declare every permitted edge; ordering does not create transitions.

Numeric enum values do not set rank. With `states: [Status.Pending, Status.Approved]`, `Pending` precedes `Approved` even if its numeric value is larger.

Ordinary objects match by contents, so a row reloaded with `{ phase: "pending" }` matches a separately declared object with the same fields. Field insertion order does not matter. Nested arrays and cyclic data also match by contents. Native runtime objects such as dates, maps, sets, URLs, and buffers use reference identity, as do functions and symbols. Treat declared state values and borrowed row states as immutable. Duplicate ordinary data states are rejected by contents; native runtime objects are duplicates only when they are the same reference.

```ts
import { defineMachine } from "continuant";

type Status = { phase: "pending" } | { phase: "approved" };
const rows = new Map<string, { id: string; status: Status }>();
rows.set("42", { id: "42", status: { phase: "pending" } });

const reviews = defineMachine({
  name: "review",
  key: "id",
  state: "status",
  states: [{ phase: "pending" }, { phase: "approved" }],
  lock: ({ id }: { id: string }) => rows.get(id),
  save: ({ id, to }) => {
    const row = { id, status: to };
    rows.set(id, row);
    return row;
  },
  events: {
    approve: {
      from: [{ phase: "pending" }],
      to: { phase: "approved" },
    },
  },
});

await reviews.send({ id: "42", event: "approve", actor: { id: "reviewer" } });
```

Import `absent` from `continuant` and use `from: [absent]` for creation. `null` and `undefined` can be ordinary declared states. When `null` is not declared, `from: [null]` also denotes creation; when it is declared, `[null]` means that actual state and creation uses `[absent]`. Both creation forms require `create`. `graph.next` uses the same state matching and remains a static lookup.


`graph.next` returns `undefined` for a missing edge or an actual `undefined` destination. Use `send` to execute and enforce the declared transition.
