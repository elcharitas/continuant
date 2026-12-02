---
layout: default
title: Continuant documentation
---

# Continuant

Continuant is a machine-driven API that makes business rules provable within declared boundaries. The code itself is the proof, requiring fewer tests and no separate proofs, with invariants and API requirements defined through `ensures`.

**Version 0.2.1.** [Release notes](https://github.com/elcharitas/continuant/releases/tag/v0.2.1).

[npm](https://www.npmjs.com/package/continuant) · [GitHub](https://github.com/elcharitas/continuant)

## Contents

- [Installation](#installation)
- [Quickstart](#quickstart)
- [Storage: `tx`](#storage-tx)
- [Validation and checks](#validation-and-checks)
- [Idempotency](#idempotency)
- [Persistence](#persistence)
- [Durable effects](#durable-effects)
- [API reference](#api-reference)

## Installation

```sh
bun add continuant
```

Or use npm:

```sh
npm install continuant
```

## Quickstart

This complete example uses an in-memory `Map`. The definition includes both `lock` and `save`.

```typescript
import { defineMachine } from "continuant";

const tx = {
  rows: new Map([
    ["42", { id: "42", status: "pending" }],
  ]),
};

const reviews = defineMachine({
  name: "review",
  key: "id",
  state: "status",
  states: ["pending", "approved", "rejected"],
  lock: ({ tx: context, id }: { tx: typeof tx; id: string }) => {
    return context.rows.get(id);
  },
  save: ({ tx, id, from, to }) => {
    const current = tx.rows.get(id);
    if (!current || current.status !== from) {
      return undefined;
    }
    const saved = { ...current, status: to };
    tx.rows.set(id, saved);
    return saved;
  },
  events: {
    approve: { from: ["pending"], to: "approved" },
    reject: { from: ["pending"], to: "rejected" },
  },
});

const approved = await reviews.send({ tx,
  id: "42",
  event: "approve",
  actor: { id: "reviewer" },
});

approved.status; // Inferred as "approved".
```

Sending `reject` after approval throws a `ContinuantError` with code `STATE`. The event is only allowed from `pending`.

Continuant infers types from the callbacks: `tx`, row identity, available events, and the destination state.

## Storage: `tx`

`tx` is the data store object you pass to `send({ tx, ...command })`. It represents your application's storage service for that operation. It can be a database transaction from an ORM, an in-memory transaction, or another storage implementation.

Continuant imposes no shape on `tx` and passes the same reference to your callbacks. You define how they use it, so the same machine API works across different kinds of applications.

We recommend a transaction that can commit or roll back related writes together. This is not required. The quickstart uses an ordinary object with a `Map`; it has no automatic rollback.

Immediate stores need no commit step. If you use database transactions, your application owns commit and rollback. Let errors reach that boundary and await commit before reporting success. Continuant does not start or finish transactions.

## Validation and checks

Use an `input` parser to validate and transform command input. Continuant awaits it and stops execution if it throws.

Add `authorize` and `guard` callbacks for permissions and preconditions. Supply the actor from your application's trusted authentication context.

- `observe` reads facts before and after a fresh transition.
- `invariants` checks those facts in both phases.
- An event's `ensures` defines its required outcome and checks it after the writes.

Predicates for `invariants` and `ensures` are synchronous and must return `true` to pass. Perform asynchronous reads in `observe`.

## Idempotency

Enable `idempotency` on events that need to recognize repeated commands. Calls to those events supply an `idempotencyKey`.

- Continuant computes a fingerprint from the machine, event, entity, actor, and parsed input.
- Your `identify` callback stores or loads the generated identity and returns the attempt number and optionally `previous.row` with it.
- A completed command calls your `handle` callback, which can return the stored result or throw. Without a handler, Continuant rejects completed commands.
- Continuant rejects a reused key with a different fingerprint.

Record completion through your existing `create` or `save` callback. Writers receive `idempotency` metadata including `attempt` and `isRetry`. A handled completed command skips transition writes.

## Persistence

`lock({ tx, id })` loads a row. `create` inserts a new entity; `save` conditionally updates an existing one. Both writers receive the full transition context, including input, actor, event, and time. Perform all related business writes there using the same `tx`, then return the resulting row. Return `undefined` when the write cannot apply.

The quickstart checks the state in memory. With a database, include that condition in the write and use appropriate locking or isolation. Continuant validates the identity and state of loaded and saved rows.

Treat borrowed row, input, actor, and transaction references as immutable.

## Durable effects

### Define storage, validation, and provider work

Import `defineDurableEffect` from `continuant/effects`. Keep the application's existing storage callbacks and provider integration. Continuant manages operation fingerprints, provider keys, fenced claims, reconciliation, and settlement. Provider handlers receive no `tx`.

The following excerpt assumes `paymentStorage` implements `EffectStorage<Tx, PaymentInput, Receipt>`, and `charge` and `findCharge` call the provider:

```ts
const payment = defineDurableEffect({
  name: "payment",
  load: paymentStorage.load,
  create: paymentStorage.create,
  save: paymentStorage.save,
  leaseMs: 30_000,
  maximumIdempotencyAgeMs: 86_400_000,
  input: (value: { orderId: string; amount: number }) => {
    if (!value.orderId || !Number.isFinite(value.amount) || value.amount <= 0) {
      throw new Error("Invalid payment");
    }
    return value;
  },
  handle({ input, idempotencyKey }) {
    return charge(input, idempotencyKey);
  },
  reconcile({ snapshot, idempotencyKey }) {
    return findCharge(snapshot, idempotencyKey);
  },
});
```

`input` is a validation callback. It can validate or transform input synchronously or asynchronously. Its parameter determines the input accepted by direct `send`; its awaited return determines the input received by `handle` and stored in the operation's `snapshot`. Use an `unknown` parameter and runtime checks for untrusted inputs. Borrowed references remain immutable by contract.

`handle` returns a confirmed `EffectOutcome`: `{ status: "succeeded", value }` or `{ status: "failed", reason }`. `reconcile` returns a confirmed outcome, `{ status: "pending" }`, or `{ status: "absent" }`. The handler receives the operation ID, input, generated provider key, fingerprint, and first-attempt timestamp. It never receives a storage context.

### Prepare work in the machine transaction

Keep the event binding's preparation and optional `onResult`. The binding's `input` callback builds the initial operation ID and raw snapshot from saved transition facts. The effect's validator checks that snapshot before Continuant fingerprints and persists it with the machine's `tx`.

```ts
events: {
  requestPayment: {
    from: ["pending"],
    to: "paymentPending",
    effects: [{
      effect: payment,
      input: ({ row }) => ({
        id: `payment:${row.id}`,
        snapshot: { orderId: row.id, amount: row.amount },
      }),
      onResult: {
        command: ({ operation, outcome }) => ({
          id: operation.snapshot.orderId,
          event: outcome.status === "succeeded"
            ? "paymentSucceeded"
            : "paymentFailed",
          actor: { id: "payment-provider" },
        }),
      },
    }],
  },
},
onTransitionSuccess: ({ row, effects }) => {
  if (effects.includes(payment.name)) {
    requestedEffects.push({ effect: payment.name, id: `payment:${row.id}` });
  }
},
```

`requestedEffects` above is an application collector for the current request. The success hook receives saved transition facts and a read-only array of effect names. It receives no `tx` or dispatcher closure. Events with effects require this hook in TypeScript. Failed preparation, audit, or final checks prevent the hook. The application must roll back transactional writes on failure.

The success hook reports machine execution, not database commit. After the enclosing transaction resolves successfully, publish the collected operation references to the queue or execute them directly. Preserve the application's durable scheduling or outbox mechanism to recover a crash between commit and queue publication. Do not call the provider or release a job to workers before commit.

Nested success hooks wait for successful enclosing machine lifecycles when asynchronous context support is available. Failed ancestors suppress notifications; unrelated work can finish independently.

### Execute prepared work without replaying the transition

A worker loads the application machine definitions and selects the effect, then sends the operation ID and declaring machine:

```ts
const execution = await payment.send({
  id: job.id,
  machine: orders,
});
```

The effect loads the persisted input. The supplied machine resolves the stored event binding and its `onResult` configuration. This works in a fresh process without the original callback and without replaying the transition. The worker needs no separate executor, registry, or public preparation method.

Missing records reject with `NOT_FOUND`. A mismatched machine or binding rejects with `CONFLICT` before provider execution. Keep machine names, event names, binding positions, and target machine names stable for outstanding operations. Operation IDs identify logical effect work; they need not equal entity IDs.

The result is `settled` with a confirmed outcome, `busy`, `uncertain`, or `superseded`. A repeated settled send returns its recorded outcome. Recovered attempts reconcile before repeating provider work. Confirmed absence permits retry only within provider idempotency retention, measured from the first claim. A lost response remains uncertain until reconciliation establishes an outcome. Storage and lifecycle failures reject.

`onResult.command` receives only `operation` and `outcome`. Continuant supplies storage when sending the returned command. Omit `machine` in `onResult` to target the declaring machine, or configure another compatible machine. The outcome and routed command writes share one accepted atomic storage boundary.

### Invoke directly with explicit input

The alternative form validates supplied input and calls the handler directly:

```ts
const outcome = await payment.send({
  id: "standalone-payment",
  input: { orderId: "order-123", amount: 5000 },
});
```

Supply exactly one of `machine` or `input`. Direct invocation does not read or create operation records, claim ownership, reconcile, settle, or invoke a machine's `onResult`. It returns the handler's outcome and propagates validation or handler errors. This is an explicit invocation without the machine-backed execution guarantees, even if the ID matches an existing record. Neither form accepts `tx`.

## API reference

| API | Purpose |
| --- | --- |
| `defineMachine` | Define states, events, persistence, and checks. |
| `machine.send` | Execute a command using your context. |
| `machine.query` | Run a configured named query with its validation and checks. |
| `machine.graph.next` | Look up an allowed destination. Does not authorize or execute a transition. |
| `create` | Persist a new row for an event with `from: [null]`. |
| `onTransitionSuccess` | Receive successful transition facts and requested effect names, without `tx`. |
| `audit` | Persist an application-defined audit entry. |
| `defineDurableEffect` | Define effect storage, input validation, provider execution, and recovery. |
| `effect.send` | Execute prepared work with id + machine, or invoke directly with id + input. |
