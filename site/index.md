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
  lock: (context: typeof tx, id: string) => {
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

const approved = await reviews.send(tx, {
  id: "42",
  event: "approve",
  actor: { id: "reviewer" },
});

approved.status; // Inferred as "approved".
```

Sending `reject` after approval throws a `ContinuantError` with code `STATE`. The event is only allowed from `pending`.

Continuant infers types from the callbacks: `tx`, row identity, available events, and the destination state.

## Storage: `tx`

`tx` is the data store object you pass to `send(tx, command)`. It represents your application's storage service for that operation. It can be a database transaction from an ORM, an in-memory transaction, or another storage implementation.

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

`lock(tx, id)` loads a row. `create` inserts a new entity; `save` conditionally updates an existing one. Both writers receive the full transition context, including input, actor, event, and time. Perform all related business writes there using the same `tx`, then return the resulting row. Return `undefined` when the write cannot apply.

The quickstart checks the state in memory. With a database, include that condition in the write and use appropriate locking or isolation. Continuant validates the identity and state of loaded and saved rows.

Treat borrowed row, input, actor, and transaction references as immutable.

## Durable effects

Use `continuant/effects` when a transition needs an external service to do work, such as charging a customer.

A payment service can accept a charge even when your application loses the response. Retrying the charge without checking its outcome can charge the customer twice. Continuant keeps that unknown outcome separate from a confirmed failure.

### How it works

1. Declare the effect on an event. After `create` or `save` returns, Continuant records the work using the same `tx` and generates its fingerprint.
2. The machine completes auditing, final invariants, and `ensures`. If a step fails, its success hook is not called.
3. Continuant leaves the active machine lifecycle and calls `onTransitionSuccess`. Your hook applies the application's storage rules and calls `dispatch()` when the prepared work can execute.
4. Continuant executes or reconciles the external work. For a confirmed outcome, the binding's optional `onResult` returns a command. Continuant sends it through the current or configured machine. The outcome and command writes share one atomic storage boundary.

### Using it with a machine

An event such as `requestPayment` moves the order to `paymentPending` and declares the payment effect. Its checks and audit describe the accepted request. The event binding's `onResult` can select `paymentSucceeded` or `paymentFailed` to record the eventual result.

Events with effects require an `onTransitionSuccess` hook in TypeScript. There is no transaction interface imposed on the hook: use your application's rules to call or defer `dispatch`. Continuant does not start a background job or infer when storage commits.

Success hooks run after the enclosing machine lifecycles succeed. Calling a captured dispatcher inside an active machine lifecycle raises `LIFECYCLE` before executing external work.

### What happens after a lost response?

The operation remains `uncertain`. Your application calls the captured dispatcher again, or retries the idempotent command to recover its dispatcher. When recovering the work, Continuant calls your `reconcile` callback to ask the external service what happened:

- If it succeeded or failed, use that confirmed outcome to complete the operation.
- If it is still pending, leave the operation uncertain and check again later.
- If the service confirms it never happened, retry with the same idempotency key while the service still remembers that key.

Once that time limit expires, Continuant leaves an absent operation uncertain instead of repeating it. Your application must resolve it.

### Example

Comments describe the callbacks supplied by your application. Continuant owns the effect's execution lifecycle.

```typescript
import { defineDurableEffect } from "continuant/effects";

const payment = defineDurableEffect({
  name: "payment",
  leaseMs: 30_000,
  maximumIdempotencyAgeMs: 86_400_000,
  load({ tx, id }) {
    // Return the stored operation using tx, or your storage service.
  },
  create({ tx, row }) {
    // Insert the row. Return it, or undefined if it already exists.
  },
  save({ id, version, row, apply }) {
    // Update only if the version matches.
    // Await apply?.(tx) within the same atomic storage boundary.
    // Return the saved row, or undefined on conflict.
  },
  invoke({ snapshot, idempotencyKey }) {
    // Call the service. Return a confirmed success or failure.
  },
  reconcile({ snapshot, idempotencyKey }) {
    // Check for success, failure, pending, or absence.
  },
});
```

For an immediate store, add the event declaration and dispatch after success:

```typescript
// Inside the machine definition:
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
onTransitionSuccess: ({ dispatch }) => dispatch(),
```

Call `dispatch()` after saving, or after commit if using a database transaction.

Effect inputs must use stable IDs and snapshots so command retries refer to the same work. Completed command retries reuse existing effect records; they do not recreate missing operations.

`dispatch()` returns a result for each effect: `settled` with its recorded outcome, `busy`, `uncertain`, or `superseded`. Repeating dispatch returns a settled operation's stored outcome.

Effect execution requires asynchronous context support from `node:async_hooks`, available in Bun and Node.js. Runtimes without it reject effect dispatch with `LIFECYCLE`. Machines remain usable without this support.

The `onResult` builder receives `operation` and `outcome`, without `tx`. Omit `machine` to target the current machine, or add `machine: receipts` to target another machine.

## API reference

| API | Purpose |
| --- | --- |
| `defineMachine` | Define states, events, persistence, and checks. |
| `machine.send` | Execute a command using your context. |
| `machine.query` | Run a configured named query with its validation and checks. |
| `machine.graph.next` | Look up an allowed destination. Does not authorize or execute a transition. |
| `create` | Persist a new row for an event with `from: [null]`. |
| `onTransitionSuccess` | Handle successful machine execution and dispatch its prepared effects when storage permits. |
| `audit` | Persist an application-defined audit entry. |
