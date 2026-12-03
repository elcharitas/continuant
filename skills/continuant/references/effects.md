# Durable effects and background execution

The [complete SQLite payment example](../examples/payment.ts) demonstrates commit boundaries, command retries, lost responses, and recovery in one business graph. See [adoption](adoption.md) for guarantee ownership and code replacement.

## Define storage, validation, and provider work

Import `defineDurableEffect` from `continuant/effects`. Keep the application's existing storage callbacks and provider integration. Continuant manages operation fingerprints, provider keys, fenced claims, reconciliation, and settlement. Provider handlers receive no `tx`.

The following excerpt assumes `paymentStorage` implements `EffectStorage<CommandInput, PaymentInput, Receipt>`, and `charge` and `findCharge` call the provider:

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

## Prepare work in the machine transaction

Keep the event binding's preparation and optional `onResult`. The binding's `input` callback builds the initial operation ID and raw snapshot from saved transition facts. The effect's validator checks that snapshot before Continuant fingerprints and persists it with the machine's parsed input.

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
        command: ({ input, operation, outcome }) => ({
          input,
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

`requestedEffects` above is an application collector for the current request. The success hook receives saved transition facts and a read-only array of effect names. It receives the same parsed input as the other lifecycle callbacks. Events with effects require this hook in TypeScript. Failed preparation, audit, or final checks prevent the hook. The application must roll back transactional writes on failure.

The success hook reports machine execution, not database commit. After the enclosing transaction resolves successfully, publish the collected operation references to the queue or execute them directly. Preserve the application's durable scheduling or outbox mechanism to recover a crash between commit and queue publication. Do not call the provider or release a job to workers before commit.

Nested success hooks wait for successful enclosing machine lifecycles when asynchronous context support is available. Failed ancestors suppress notifications; unrelated work can finish independently.

## Execute prepared work without replaying the transition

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

`onResult.command` receives `{ input, operation, outcome }` and returns a complete command, including any input required by the target machine. Storage supplies fresh application input through `apply({ input })` within the accepted atomic outcome boundary. Omit `machine` in `onResult` to target the declaring machine, or configure another compatible machine. The outcome and routed command writes share one accepted atomic storage boundary.

## Invoke directly with explicit input

The alternative form validates supplied input and calls the handler directly:

```ts
const outcome = await payment.send({
  id: "standalone-payment",
  input: { orderId: "order-123", amount: 5000 },
});
```

Supply exactly one of `machine` or `input`. Direct invocation does not read or create operation records, claim ownership, reconcile, settle, or invoke a machine's `onResult`. It returns the handler's outcome and propagates validation or handler errors. This is an explicit invocation without the machine-backed execution guarantees, even if the ID matches an existing record. Neither form accepts `tx`.

## Preserve storage guarantees

- `load({ input, id })` reads preparation state in the machine transaction. Execution calls `load({ id })` against committed storage. Preparation input is not persisted with the provider snapshot.
- `create({ input, row })` inserts the prepared record in the business transaction.
- `save({ id, version, row, apply })` accepts only the expected stored version. When present, await `apply({ input })` exactly once in the same atomic boundary as the outcome write. A routed-command failure must roll back both writes. Storage supplies fresh application-defined input to `apply`; `onResult.command` receives it as `input` and builds a complete new command. The routed machine validates that command input before its lifecycle begins.
- Preserve generated metadata and enforce conditional writes. Continuant verifies accepted records and rejects stale ownership.
- Completed command retries recover existing preparations; they must not create missing effect records.
- Machine-backed execution requires async context support and rejects inside active machine lifecycles. Direct input invocation intentionally bypasses that execution protocol.

## Use the complete post-commit handoff

The complete example's `request` method awaits the application transaction and returns the committed row and operation references. Its success hook does not execute external work. Since that endpoint requests one known effect, it can derive the operation ID from the committed row without attaching execution callbacks to the transaction.

```ts
const accepted = await application.request("42", "request-42");
for (const job of accepted.jobs) {
  await queue.enqueue(job);
}
```

The queue is application-owned. A worker constructs the same machine definitions and calls `payment.send({ id: job.id, machine: orders })`. It does not repeat the original transition. A direct post-commit call can use the same operation reference when a queue is unnecessary.

The example retries the original command to reuse its recorded acceptance, then demonstrates uncertain provider work, fresh-worker reconciliation, and a settled retry. Its SQLite transaction wrapper rolls back callback failures and awaits commit before returning. The demo executes serially on one connection; use the application's existing transaction/concurrency boundary in production.

The in-memory database and provider fixture make the demo disposable. Use persistent application storage for restart durability. An accepted transition's durable effect record makes pending work recoverable, but the application must still arrange discovery and scheduling after a crash between commit and queue publication. The example does not claim an in-memory job list closes that gap.
