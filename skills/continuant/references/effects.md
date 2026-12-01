# Effects and business handoff

Use `defineDurableEffect` from `continuant/effects` for external provider work that must survive response loss or retries. Define a machine event such as `requestPayment` that moves to `paymentPending`; a later confirmed outcome can move it to `paid` or `paymentFailed`.

## Define the provider and storage callbacks

This is a configuration outline. Comments describe application implementations; it is not a runnable storage adapter.

```ts
import { defineDurableEffect } from "continuant/effects";

const payment = defineDurableEffect({
  name: "payment",
  leaseMs: 30_000,
  maximumIdempotencyAgeMs: 86_400_000,
  load({ tx, id }) {
    // Return the stored operation; tx is absent during dispatch.
  },
  create({ tx, row }) {
    // Insert the prepared row, or return undefined on conflict.
  },
  save({ id, version, row, apply }) {
    // Atomically update if version matches; await apply?.(tx).
    // Commit and return the row; roll back failures.
    // On conflict, return undefined without calling apply.
  },
  invoke({ snapshot, idempotencyKey }) {
    // Call the provider; return confirmed success or failure.
  },
  reconcile({ snapshot, idempotencyKey }) {
    // Return success, failure, pending, or confirmed absence.
  },

});
```

Outcome routing belongs to the machine event's effect binding, so the same provider effect can serve different business flows. The effect definition contains no `handoff` callback.

Provider success returns `{ status: "succeeded", value }`; confirmed failure returns `{ status: "failed", reason }`. Reconciliation can also return `{ status: "pending" }` or `{ status: "absent" }`.

## Declare the work on an event

Add this excerpt to the machine definition:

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
    }],
  },
},
onTransitionSuccess({ tx, dispatch }) {
  // Apply application storage rules, then call or defer dispatch().
},
```

`onResult` is optional. Its command builder receives only `operation` and `outcome`, with inferred snapshot and result types. Continuant sends the returned command through the declaring machine's existing lifecycle. Declare the destination events, such as `paymentSucceeded` and `paymentFailed`, on that machine.

To route to another machine, add `machine: receipts` alongside `command` in `onResult`. The command must match that machine's identity, event, input, idempotency, and audit contracts. Both machines must accept the storage context supplied by effect `save`. No self-reference is needed for the default target.

The operation ID and snapshot must remain stable for the same logical work. Different operations need different IDs. Continuant generates the fingerprint and provider idempotency key; callers do not supply either. It also records the declaring machine, event, binding position, and target identity. Reusing an operation ID from a different binding conflicts. Keep machine names and binding positions stable for work awaiting recovery.

## Use the store's readiness boundary

The writer runs first. Continuant prepares effect records using the same `tx`, then completes audit and final checks. After enclosing machine lifecycles succeed, `onTransitionSuccess` receives a reusable `dispatch` function outside active lifecycles.

With an immediate store, work is ready after the transition succeeds. Dispatch directly:

```ts
onTransitionSuccess: async ({ dispatch }) => {
  await dispatch();
},
```

No commit callback, transaction wrapper, or job queue is required. An in-memory store loses its work on restart; restart recovery requires persistent records.

Call `dispatch()` after saving, or after commit if using a database transaction. If commit happens outside `send`, retain the dispatcher for the caller rather than awaiting commit inside the hook. Continuant does not infer commit, start a background job, or install a worker.

Calling a captured dispatcher inside an active machine lifecycle rejects with `LIFECYCLE` before provider execution. Dispatch requires asynchronous context support from `node:async_hooks`, available in Bun and Node.js. Unsupported runtimes reject dispatch while ordinary machines remain usable.

## Persist and recover

- `load` returns stored metadata. During preparation it receives the machine `tx`; during dispatch it reads committed work without that argument.
- `create` records prepared work within the machine transaction.
- `save` conditionally replaces the expected version. When `apply` is present, await it exactly once using the same atomic storage boundary as the outcome write. A routed command failure must leave both writes unaccepted. This can use a database transaction or an in-memory store with atomic staging.
- Continuant manages versions, claims, attempt counts, leases, and the `prepared`, `running`, `uncertain`, and `settled` states. Preserve its generated metadata.
- Provider response loss leaves work uncertain. Recovery reconciles before repeating provider work. Confirmed absence permits retry only within provider idempotency retention, measured from the first claim.

`dispatch()` returns an effect name, operation ID, and status for each item: `settled` with its confirmed outcome, `busy`, `uncertain`, or `superseded`. A settled provider failure is an outcome; storage and lifecycle failures reject.

If dispatch is deferred, retain each accepted transition's dispatcher with its saved work. A single variable for the latest dispatcher loses earlier operations when another command succeeds. Repeat the relevant dispatchers for recovery, or use completed idempotent commands to recover them. Persisted records survive restarts; the application must arrange re-entry and scheduling. A completed retry validates existing effect records rather than recreating missing work.

Do not call public `prepare`, `run`, `claim`, or `settle` methods; they are not part of this API. Use the declared event and the supplied dispatcher.


## Recover failed dispatches

Keep the dispatcher until the application accepts its result. If a provider response is lost, call the same dispatcher again; Continuant reconciles the operation before another provider call. A `busy` result means the existing claim still owns the work. Retry after its lease expires, using the application's scheduler or a later request.

If the outcome's routed machine command fails, the effect remains recoverable. A running claim can remain busy until lease expiry before reconciliation. Do not mark the business event successful yourself or bypass the machine to force settlement.

The application chooses immediate execution, a later request, or a scheduler. Continuant supplies the execution and recovery rules, without requiring a background process.
